//! CLI sessions have a working folder. An Electron catalog mirror is never
//! edited in place: Electron can re-sync it at any moment.
mod desktop;
pub use desktop::publish;

use crate::terminal::{clean, compact};
use crate::tui::output;
use anyhow::{bail, ensure, Context, Result};
use serde_json::json;
use std::{collections::HashMap, path::Path, sync::Arc};
use worldbase_core::{dispatcher, ConnectionContext, Hub};
use worldbase_memory::{is_companion_conversation, Store};
use worldbase_protocol::{
    method,
    types::{ConversationMeta, Role},
};

fn key(id: &str) -> String {
    format!("cli.workspace.{id}")
}

pub fn remember(store: &Store, id: &str, root: &Path) -> Result<()> {
    store.set_setting(&key(id), &json!(root))
}

fn workspace(store: &Store, id: &str) -> Result<Option<String>> {
    Ok(store
        .get_setting(&key(id))?
        .and_then(|v| v.as_str().map(String::from)))
}

fn visible(c: &ConversationMeta) -> bool {
    c.message_count > 0 && !c.id.starts_with("group-") && !is_companion_conversation(&c.id)
}

pub fn rows(store: &Store, query: &str, limit: u32) -> Result<Vec<ConversationMeta>> {
    ensure!((1..=500).contains(&limit), "会话数量需在 1 到 500 之间");
    collect(store, query, "", limit as usize)
}

fn collect(
    store: &Store,
    query: &str,
    prefix: &str,
    limit: usize,
) -> Result<Vec<ConversationMeta>> {
    let mut catalog = desktop::catalog(store)
        .into_iter()
        .filter(|row| row.id.starts_with(prefix))
        .map(|row| (row.id.clone(), row))
        .collect::<HashMap<_, _>>();
    let mut rows = vec![];
    let mut offset = 0;
    while rows.len() < limit {
        let page = store.conversation_page(query, 50, offset, None)?;
        let done = page.len() < 50;
        for mut c in page
            .into_iter()
            .filter(visible)
            .filter(|c| c.id.starts_with(prefix))
        {
            if let Some(row) = catalog.remove(&c.id) {
                if row.updated_at.trim_end_matches('Z') > c.updated_at.trim_end_matches('Z') {
                    if let Some(messages) = desktop::snapshot(store, &row.id) {
                        if !messages.is_empty()
                            && !desktop::duplicate(store, &row.id, Some(&messages))?
                        {
                            rows.push(row.summary(&messages));
                        }
                        continue;
                    }
                }
                c.title = row.title;
            }
            if !desktop::duplicate(store, &c.id, None)? {
                rows.push(c);
            }
        }
        if done {
            break;
        }
        offset += 50;
    }
    // Read JSON-only histories lazily. Recent desktop work is available
    // before the desktop's background search-index sync finishes.
    let mut extra = catalog.into_values().collect::<Vec<_>>();
    extra.sort_by(|a, b| {
        b.updated_at
            .trim_end_matches('Z')
            .cmp(a.updated_at.trim_end_matches('Z'))
            .then_with(|| a.id.cmp(&b.id))
    });
    let needle = query.trim().to_lowercase();
    let mut inserted = 0;
    for row in extra {
        if inserted >= limit
            || rows.get(limit - 1).is_some_and(|last| {
                last.updated_at.trim_end_matches('Z') > row.updated_at.trim_end_matches('Z')
            })
        {
            break;
        }
        let search_text = !needle.is_empty() && !row.title.to_lowercase().contains(&needle);
        if search_text {
            if let Some(c) = store.get_conversation(&row.id)? {
                if c.message_count > 0
                    && c.updated_at.trim_end_matches('Z') >= row.updated_at.trim_end_matches('Z')
                {
                    continue; // Already searched by SQLite.
                }
            }
        }
        let Some(messages) = desktop::snapshot(store, &row.id) else {
            continue;
        };
        if search_text
            && !messages
                .iter()
                .any(|msg| msg.content.to_lowercase().contains(&needle))
        {
            continue;
        }
        if !messages.is_empty() && !desktop::duplicate(store, &row.id, Some(&messages))? {
            rows.push(row.summary(&messages));
            inserted += 1;
        }
    }
    rows.sort_by(|a, b| {
        b.updated_at
            .trim_end_matches('Z')
            .cmp(a.updated_at.trim_end_matches('Z'))
    });
    rows.truncate(limit);
    Ok(rows)
}

pub fn label(c: &ConversationMeta) -> String {
    let date = c.updated_at.replace('T', " ");
    format!(
        "{}  ·  {}  ·  {}",
        compact(&c.id, 10),
        date.chars().take(16).collect::<String>(),
        compact(&c.title, 64)
    )
}

pub fn list(store: &Store, query: &str, limit: u32, json: bool) -> Result<()> {
    let rows = rows(store, query, limit)?;
    if json {
        output!("{}", serde_json::to_string(&rows)?);
    } else {
        if rows.is_empty() {
            output!("没有匹配的会话");
        }
        for c in rows {
            output!(
                "{}  {}  {}",
                clean(&c.id),
                compact(&c.title, 54),
                workspace(store, &c.id)?
                    .map(|s| compact(&s, 64))
                    .unwrap_or_else(|| "共享记录 · 继续时创建分支".into())
            );
        }
    }
    Ok(())
}

pub fn find(store: &Store, selector: &str, root: &Path) -> Result<ConversationMeta> {
    if selector != "last" {
        ensure!(selector.chars().count() >= 4, "请提供至少 4 位的会话 ID");
        if let Some(c) = store.get_conversation(selector)?.filter(visible) {
            return Ok(c);
        }
        let mut matches = collect(store, "", selector, 2)?;
        ensure!(matches.len() <= 1, "匹配到多个会话，请使用更长的 ID");
        return matches
            .pop()
            .context("找不到会话，请用 worldbase sessions 查看");
    }
    // --last never silently forwards a desktop-only conversation to a CLI
    // provider. Those are resumed explicitly via ID or the session picker.
    let mut offset = 0;
    loop {
        let page = store.conversation_page("", 100, offset, None)?;
        let done = page.len() < 100;
        for c in page.into_iter().filter(visible) {
            if workspace(store, &c.id)?.as_deref().map(Path::new) == Some(root) {
                return Ok(c);
            }
        }
        if done {
            break;
        }
        offset += 100;
    }
    bail!("当前目录还没有 CLI 会话。用 worldbase sessions 查看所有会话")
}

pub async fn resume(
    hub: &Arc<Hub>,
    selector: &str,
    root: &Path,
    fork: bool,
) -> Result<ConversationMeta> {
    let source = find(&hub.store, selector, root)?;
    let folder = workspace(&hub.store, &source.id)?;
    if !fork && folder.as_deref().map(Path::new) == Some(root) {
        return Ok(source);
    }
    let mut source = source;
    if folder.is_none() {
        if let Some(messages) = desktop::snapshot(&hub.store, &source.id) {
            ensure!(!messages.is_empty(), "该桌面会话暂无可继续的文本内容");
            source.agent_id = None;
            // Desktop message IDs are strings. A zero anchor denotes a
            // detached snapshot, without inventing a local SQLite row ID.
            let branch = hub.store.create_forked_conversation(
                &source,
                0,
                &format!("{} · 分叉", source.title),
            )?;
            hub.store.replace_messages(&branch.id, &messages)?;
            return finish_fork(&hub.store, &branch.id, root);
        }
        // The desktop search index also contains tool details and attachment
        // previews. Do not pass that index to a model as a transcript.
        ensure!(
            !hub.store.is_catalog_mirror_only(&source.id)?,
            "无法读取桌面会话原文，请在桌面端确认该会话仍可打开"
        );
    }
    let msg = hub
        .store
        .list_messages(&source.id, 1)?
        .pop()
        .context("会话为空")?;
    let result = dispatcher::dispatch(
        hub,
        &ConnectionContext::new(crate::cli_capabilities(false)),
        method::CONVERSATION_FORK,
        json!({"conversationId":source.id,"messageId":msg.id,"mode":"fork"}),
    )
    .await
    .map_err(|e| anyhow::anyhow!("{}", e.message))?;
    let id = result["conversationId"]
        .as_str()
        .context("创建会话分支失败")?;
    finish_fork(&hub.store, id, root)
}

fn finish_fork(store: &Store, id: &str, root: &Path) -> Result<ConversationMeta> {
    remember(store, id, root)?;
    publish(store, id, false);
    if crate::tui::active() {
        crate::tui::notice("已创建分支，原会话保持不变");
    } else {
        eprintln!("已创建分支 {id}，原会话保持不变");
    }
    store.get_conversation(id)?.context("读取分支失败")
}

pub fn history(store: &Store, id: &str, limit: u32) -> Result<()> {
    ensure!(!is_companion_conversation(id), "找不到会话");
    let mut previous_answer = false;
    let mut tools = crate::tui::HistoryTools::default();
    let mut messages = store.list_messages(id, limit)?.into_iter().peekable();
    while let Some(msg) = messages.next() {
        // A page can start halfway through a tool batch. A result row is
        // provider context, never a user prompt or a raw transcript entry.
        if !msg.tool_results.is_empty() && msg.tool_calls.is_empty() {
            continue;
        }
        let name = match msg.role {
            Role::User => "›",
            Role::Assistant => "●",
            _ => continue,
        };
        if msg.role == Role::User || !msg.content.is_empty() {
            tools.flush();
        }
        if !msg.content.is_empty() {
            if matches!(msg.role, Role::Assistant)
                && (crate::tui::active() || crate::terminal::is_tty())
            {
                crate::tui::history_answer(&msg.content)?;
            } else if crate::tui::active() {
                if previous_answer {
                    crate::tui::line("");
                }
                crate::tui::user(&msg.content);
            } else {
                output!("{name} {}", compact(&msg.content, 500));
            }
            previous_answer = matches!(msg.role, Role::Assistant);
        }
        if crate::tui::active() && msg.role == Role::Assistant && !msg.tool_calls.is_empty() {
            let mut results = msg.tool_results;
            while let Some(receipt) =
                messages.next_if(|next| !next.tool_results.is_empty() && next.tool_calls.is_empty())
            {
                results.extend(receipt.tool_results);
            }
            tools.append(msg.tool_calls, results);
            previous_answer = true;
        }
    }
    tools.flush();
    Ok(())
}
