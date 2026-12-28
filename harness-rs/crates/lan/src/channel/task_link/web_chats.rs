//! Explicit desktop consent for reading ordinary conversations and starting
//! text turns. Never accept a host id, model, tool, path or arbitrary RPC.
use super::{clean, util, Kind, TaskLink};
use ring::hmac;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{collections::HashMap, sync::Mutex};
use uuid::Uuid;

pub const HOST_WEB_CHAT: &str = "taskLink.webChat";

#[cfg(test)]
mod tests;

pub(super) fn handle(key: &hmac::Key, value: Value) -> String {
    let tag = hmac::sign(key, value.to_string().as_bytes());
    Uuid::from_slice(&tag.as_ref()[..16])
        .expect("SHA-256 tag")
        .simple()
        .to_string()
}

pub(super) fn task_handle(key: &hmac::Key, kind: Kind, id: &str) -> String {
    handle(key, json!([kind, id]))
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
enum Query {
    Conversations {},
    Messages {
        #[serde(rename = "threadId")]
        thread_id: String,
        before: Option<Cursor>,
        known: Option<Uuid>,
    },
    Prompt {
        #[serde(rename = "threadId")]
        thread_id: Option<String>,
        ticket: Uuid,
        text: String,
    },
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Cursor {
    index: u32,
    offset: u32,
}

#[derive(Serialize, Deserialize, PartialEq, Clone, Copy)]
#[serde(rename_all = "lowercase")]
enum Status {
    Running,
    Completed,
    Stopped,
    Failed,
    Idle,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Summary {
    id: String,
    title: String,
    status: Status,
    stream_id: Option<String>,
}

#[derive(Deserialize)]
struct Catalog {
    chats: Vec<Summary>,
    truncated: bool,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Role {
    User,
    Assistant,
}

#[derive(Serialize, Deserialize)]
struct Message {
    index: u32,
    offset: u32,
    role: Role,
    text: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Page {
    status: Status,
    revision: String,
    messages: Vec<Message>,
    before: Option<Cursor>,
    stream_id: Option<String>,
    #[serde(default)]
    writable: bool,
}

struct Seen {
    stamp: Uuid,
    revision: String,
    ticket: Option<Uuid>,
}

#[derive(Default)]
struct State {
    threads: HashMap<String, String>,
    create: Option<Uuid>,
    seen: HashMap<String, Seen>,
}

#[derive(Default)]
pub(super) struct Chats {
    state: Mutex<State>,
    // In-order host snapshots keep an old catalog from invalidating a newly
    // minted send ticket. A second request never queues a future write.
    busy: tokio::sync::Mutex<()>,
}

fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 256 && !id.chars().any(char::is_control)
}

fn task(key: &hmac::Key, stream: Option<&str>) -> Option<String> {
    stream
        .filter(|s| valid_id(s))
        .map(|s| task_handle(key, Kind::Chat, s))
}

fn summary(key: &hmac::Key, row: Summary, threads: &mut HashMap<String, String>) -> Option<Value> {
    let title = clean(&row.title);
    if !valid_id(&row.id) || title.is_empty() {
        return None;
    }
    let id = handle(key, json!(["conversation", row.id]));
    threads.insert(id.clone(), row.id);
    Some(json!({"threadId":id,"title":title,"status":row.status,
        "taskThreadId":task(key,row.stream_id.as_deref())}))
}

impl Chats {
    pub(super) fn clear(&self) {
        *util::lock(&self.state) = State::default();
    }

    pub(super) async fn answer(&self, link: &TaskLink, body: Value) -> Value {
        let Ok(query) = serde_json::from_value::<Query>(body) else {
            return json!({"status":400});
        };
        let Ok(_guard) = self.busy.try_lock() else {
            return json!({"status":409});
        };
        let live = || {
            util::lock(&link.grant)
                .as_ref()
                .is_some_and(|g| g.control && g.remaining() > 0)
        };
        if !live() {
            return json!({"status":403});
        }
        let response = self.run(link, query).await;
        if !live() {
            self.clear();
            return json!({"status":403});
        }
        match response {
            Ok(result) if result.to_string().len() <= 43500 => {
                json!({"status":200,"result":result})
            }
            Ok(_) => json!({"status":503}),
            Err(code) => json!({"status":code}),
        }
    }

    async fn run(&self, link: &TaskLink, query: Query) -> Result<Value, u16> {
        let key = link.browser_threads.as_ref().ok_or(403u16)?;
        let ask = |payload| link.host.request(HOST_WEB_CHAT, payload);
        match query {
            Query::Conversations {} => {
                let reply = ask(json!({"op":"catalog"})).await.map_err(|_| 503u16)?;
                let catalog: Catalog = serde_json::from_value(reply).map_err(|_| 503u16)?;
                let mut threads = HashMap::new();
                let truncated = catalog.truncated || catalog.chats.len() > 40;
                let chats: Vec<_> = catalog
                    .chats
                    .into_iter()
                    .take(40)
                    .filter_map(|row| summary(key, row, &mut threads))
                    .collect();
                let mut state = util::lock(&self.state);
                state.seen.retain(|id, _| threads.contains_key(id));
                state.threads = threads;
                // Polling a background run must not invalidate an outstanding
                // draft's create ticket. It is consumed exactly once on send.
                let ticket = *state.create.get_or_insert_with(Uuid::new_v4);
                Ok(json!({"chats":chats,"truncated":truncated,"createTicket":ticket}))
            }
            Query::Messages {
                thread_id,
                before,
                known,
            } => {
                let id = util::lock(&self.state)
                    .threads
                    .get(&thread_id)
                    .cloned()
                    .ok_or(409u16)?;
                let older = before.is_some();
                let reply = ask(json!({"op":"read","id":id,"before":before}))
                    .await
                    .map_err(|_| 503u16)?;
                if reply.is_null() {
                    return Err(409);
                }
                let page: Page = serde_json::from_value(reply).map_err(|_| 503u16)?;
                if page.revision.len() != 64
                    || !page.revision.bytes().all(|b| b.is_ascii_hexdigit())
                    || page.messages.len() > 48
                    || page.messages.iter().any(|m| m.text.len() > 36000)
                {
                    return Err(503);
                }
                let mut state = util::lock(&self.state);
                let can_send = page.writable && page.status != Status::Running;
                // Selecting a thread can coincide with a send. An identical
                // snapshot must not rotate an unspent ticket in that race.
                let seen = state.seen.get(&thread_id).filter(|s| {
                    !older && s.revision == page.revision && can_send == s.ticket.is_some()
                });
                if seen.is_some_and(|s| Some(s.stamp) == known) {
                    return Ok(json!({"unchanged":true}));
                }
                let stamp = seen.map(|s| s.stamp).unwrap_or_else(Uuid::new_v4);
                let ticket = (!older && can_send)
                    .then(|| seen.and_then(|s| s.ticket).unwrap_or_else(Uuid::new_v4));
                if !older && seen.is_none() {
                    state.seen.insert(
                        thread_id,
                        Seen {
                            stamp,
                            revision: page.revision,
                            ticket,
                        },
                    );
                }
                Ok(json!({"status":page.status, "messages":page.messages,
                    "taskThreadId":task(key,page.stream_id.as_deref()),
                    "before":page.before,"stamp":stamp,"ticket":ticket}))
            }
            Query::Prompt {
                thread_id,
                ticket,
                text,
            } => {
                let text = text.trim();
                if text.is_empty()
                    || text.chars().count() > 1000
                    || text
                        .chars()
                        .any(|ch| ch.is_control() && !matches!(ch, '\t' | '\n' | '\r'))
                {
                    return Err(400);
                }
                let payload = {
                    let mut state = util::lock(&self.state);
                    if let Some(id) = thread_id.as_ref() {
                        let native = state.threads.get(id).cloned().ok_or(409u16)?;
                        let seen = state
                            .seen
                            .get_mut(id)
                            .filter(|s| s.ticket == Some(ticket))
                            .ok_or(409u16)?;
                        seen.ticket = None;
                        json!({"op":"send","id":native,"revision":seen.revision,"text":text})
                    } else {
                        if state.create != Some(ticket) || state.threads.len() > 40 {
                            return Err(409);
                        }
                        state.create = None;
                        json!({"op":"send","text":text})
                    }
                };
                let reply = ask(payload).await.map_err(|_| 503u16)?;
                if let Some(reason) = reply["reason"]
                    .as_str()
                    .filter(|r| matches!(*r, "provider" | "busy" | "changed" | "storage"))
                {
                    return Ok(json!({"ok":false,"reason":reason}));
                }
                let row: Summary = serde_json::from_value(reply).map_err(|_| 503u16)?;
                if thread_id.is_some_and(|id| id != handle(key, json!(["conversation", row.id]))) {
                    return Err(503);
                }
                let mut state = util::lock(&self.state);
                let chat = summary(key, row, &mut state.threads).ok_or(503u16)?;
                Ok(json!({"ok":true,"chat":chat}))
            }
        }
    }
}
