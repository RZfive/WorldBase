//! Projection of the same running handles and stores that service the desktop.
//! Never export a conversation body, run context, project path or prompt.
use super::{dispatcher, lock, Capabilities, ConnectionContext, Hub};
use serde_json::{json, Value};
use std::{collections::HashSet, sync::Arc};
use worldbase_protocol::method;

fn schedule_of(stream: &str) -> Option<&str> {
    // The schedule id can itself contain dashes. Strip only the run UUID.
    let tail = stream.strip_prefix("schedule-")?;
    let suffix = tail.get(tail.len().checked_sub(36)?..)?;
    uuid::Uuid::parse_str(suffix).ok()?;
    tail.strip_suffix(suffix)?.strip_suffix('-')
}

fn active_schedules(hub: &Hub) -> HashSet<String> {
    lock(&hub.runs)
        .keys()
        .filter_map(|s| schedule_of(s).map(str::to_owned))
        .collect()
}

fn runs(hub: &Hub) -> Vec<Value> {
    let handles = lock(&hub.runs)
        .iter()
        .filter(|(stream, run)| {
            schedule_of(stream).is_none()
                && run.group_collaboration.is_none()
                && run.subagent_nesting_depth == 0
        })
        .map(|(id, run)| {
            (
                id.clone(),
                run.conversation_id.clone(),
                run.interactive,
                run.abort.is_cancelled(),
            )
        })
        .collect::<Vec<_>>();
    let mut rows = Vec::with_capacity(handles.len());
    for (id, conversation, interactive, stopping) in handles {
        let group = lock(&hub.group_sessions)
            .get(&id)
            .map(|g| (g.topic.clone(), g.room));
        let (kind, title, can_steer) = if let Some((topic, room)) = group {
            ("group", topic, room)
        } else {
            let title = hub
                .store
                .get_conversation(&conversation)
                .ok()
                .flatten()
                .map(|c| c.title)
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| "Agent".into());
            ("chat", title, interactive)
        };
        let actions = if stopping || !interactive {
            vec![]
        } else if can_steer {
            vec!["stop", "steer"]
        } else {
            vec!["stop"]
        };
        rows.push(json!({
            "kind": kind,
            "id": id,
            "title": title,
            "status": if stopping {"stopping"} else {"running"},
            "actions": actions
        }));
    }
    rows
}

pub(super) async fn list(hub: &Arc<Hub>, host: Value) -> Result<Value, String> {
    let mut rows = runs(hub);
    // Only the Electron-owned sources are accepted here.
    if let Value::Array(extra) = host {
        rows.extend(extra.into_iter().filter(|row| {
            matches!(
                row["kind"].as_str(),
                Some("bot" | "video" | "terminal" | "studio" | "team")
            )
        }))
    }
    let running = active_schedules(hub);
    for task in hub.scheduler.list().map_err(|e| e.to_string())? {
        if task.hidden || worldbase_scheduler::is_bot_task(&task) {
            continue;
        }
        let state = if running.contains(&task.id) {
            "running"
        } else if !task.enabled {
            "paused"
        } else {
            match task.last_status.as_str() {
                "retrying" => "retrying",
                "failed" => "failed",
                "completed" => "completed",
                _ => "ready",
            }
        };
        let actions = if task.enabled && !matches!(state, "running" | "retrying") {
            vec!["run"]
        } else {
            vec![]
        };
        rows.push(json!({"kind":"schedule","id":task.id,"title":task.name,"status":state,"actions":actions}));
    }
    let states = hub.projects.process_states().await;
    for project in hub.projects.project_metas().map_err(|e| e.to_string())? {
        let Some(id) = project["id"].as_str() else {
            continue;
        };
        let title = project["name"]
            .as_str()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(id);
        let (status, actions) = match states.get(id).map(String::as_str) {
            Some("running") => ("running", vec!["stop"]),
            Some("starting") => ("starting", vec!["stop"]),
            Some("stopping") => ("stopping", vec![]),
            Some("failed" | "error") => ("failed", vec!["start"]),
            _ => ("stopped", vec!["start"]),
        };
        rows.push(
            json!({"kind":"project","id":id,"title":title,"status":status,"actions":actions}),
        );
    }
    for (index, item) in hub
        .store
        .load_studio_tasks()
        .map_err(|e| e.to_string())?
        .into_iter()
        .enumerate()
    {
        let Some(id) = item["id"].as_str() else {
            continue;
        };
        let status = match item["status"].as_str() {
            Some("queued") => "queued",
            Some("error") => "failed",
            _ => continue,
        };
        rows.push(
            json!({"kind":"studio","id":id,"title":format!("Studio · {}",index+1),"status":status}),
        );
    }
    // An active task must not fall off the end of a large stopped project list.
    rows.sort_by_key(|r| match r["status"].as_str() {
        Some("waiting") if r["kind"] == "team" => 0,
        Some("running" | "starting" | "stopping" | "waiting") => 1,
        Some("queued" | "retrying") => 2,
        Some("failed") => 3,
        _ => 4,
    });
    Ok(Value::Array(rows))
}

/// Translate a checked one-use ticket to exactly one existing operation.
/// The id came from the last native snapshot, never from a remote parameter.
pub(super) async fn command(hub: &Arc<Hub>, input: Value) -> Result<Value, String> {
    let id = input["id"].as_str().ok_or("task")?;
    let kind = input["kind"].as_str().ok_or("kind")?;
    let action = input["action"].as_str().ok_or("action")?;
    let (op, params) = match (kind, action) {
        ("chat" | "group", "steer" | "stop") => {
            if !lock(&hub.runs).get(id).is_some_and(|r| {
                r.interactive
                    && !r.abort.is_cancelled()
                    && r.group_collaboration.is_none()
                    && r.subagent_nesting_depth == 0
            }) {
                return Ok(Value::Bool(false));
            }
            let group = lock(&hub.group_sessions).get(id).map(|g| g.room);
            if (kind == "group") != group.is_some() {
                return Ok(Value::Bool(false));
            }
            match (action, group) {
                ("stop", _) => (method::CHAT_ABORT, json!({"streamId":id})),
                (_, None) => (
                    method::CHAT_STEER,
                    json!({"streamId":id,"text":input["text"]}),
                ),
                (_, Some(true)) => (
                    method::GROUP_INJECT,
                    json!({"id":id,"content":input["text"],"routeMentions":true}),
                ),
                _ => return Ok(Value::Bool(false)),
            }
        }
        ("schedule", "run") => {
            if active_schedules(hub).contains(id)
                || !hub
                    .scheduler
                    .list()
                    .map_err(|e| e.to_string())?
                    .iter()
                    .any(|entry| {
                        entry.id == id
                            && entry.enabled
                            && !entry.hidden
                            && entry.last_status != "retrying"
                            && !worldbase_scheduler::is_bot_task(entry)
                    })
            {
                return Ok(Value::Bool(false));
            }
            (method::SCHEDULE_RUN, json!({"id":id}))
        }
        ("project", "start" | "stop") => {
            if hub.projects.project_meta(id).is_err() {
                return Ok(Value::Bool(false));
            }
            let active = matches!(
                hub.projects
                    .process_states()
                    .await
                    .get(id)
                    .map(String::as_str),
                Some("starting" | "running")
            );
            if active != (action == "stop") {
                return Ok(Value::Bool(false));
            }
            (
                if active {
                    method::PROJECT_DEV_STOP
                } else {
                    method::PROJECT_DEV_START
                },
                json!({"project":id,"install":false}),
            )
        }
        _ => return Ok(Value::Bool(false)),
    };
    let context = ConnectionContext::new(Capabilities::desktop());
    let result = dispatcher::dispatch(hub, &context, op, params)
        .await
        .map_err(|err| err.message)?;
    let done = match op {
        method::CHAT_ABORT => result["aborted"].as_u64().unwrap_or(0) > 0,
        method::CHAT_STEER => result["queued"] == true,
        method::GROUP_INJECT => result["queued"].as_u64().unwrap_or(0) > 0,
        method::SCHEDULE_RUN => result["streamId"].is_string(),
        method::PROJECT_DEV_STOP => result["stopped"] == true,
        method::PROJECT_DEV_START => matches!(
            result["status"].as_str(),
            Some("running" | "starting" | "already_running")
        ),
        _ => false,
    };
    Ok(Value::Bool(done))
}
