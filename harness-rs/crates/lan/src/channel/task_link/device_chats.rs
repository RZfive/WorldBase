//! Per-grant projection of desktop history. The computer chooses the scope,
//! paths and provider settings. A controller never supplies a native id.
use super::{clean, util, web_chats::handle, TaskLink, HOST_COMMAND};
use ring::hmac;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, VecDeque},
    sync::Mutex,
};
use uuid::Uuid;

mod receipts;
#[cfg(test)]
mod tests;

pub const HOST_DEVICE_CHAT: &str = "taskLink.deviceChat";
pub(super) const MAX_REPLY: usize = 43_500;

fn browser_task(link: &TaskLink, stream: Option<&str>) -> Option<String> {
    let key = link.browser_threads.as_ref()?;
    Some(super::web_chats::task_handle(
        key,
        super::Kind::Chat,
        stream?,
    ))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Envelope {
    pub(super) op: String,
    pub(super) query: Query,
}

#[derive(Deserialize, Serialize)]
#[serde(
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    tag = "op",
    deny_unknown_fields
)]
pub(super) enum Query {
    Catalog {
        offset: Option<u32>,
        search: Option<String>,
        project: Option<String>,
    },
    Choices {
        kind: ChoiceKind,
        offset: Option<u32>,
    },
    Messages {
        thread_id: String,
        before: Option<Cursor>,
        known: Option<Uuid>,
    },
    Receipt {
        ticket: Uuid,
    },
    Prompt {
        thread_id: Option<String>,
        ticket: Uuid,
        text: String,
        model: Option<String>,
        project: Option<String>,
    },
    Interrupt {
        thread_id: String,
        ticket: Uuid,
        text: Option<String>,
    },
}

#[derive(Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum ChoiceKind {
    Projects,
    Models,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Cursor {
    index: u32,
    offset: u32,
}

fn token(s: &str) -> bool {
    s.len() == 32 && s.bytes().all(|c| c.is_ascii_hexdigit())
}
fn valid_text(text: &str, max: usize) -> bool {
    !text.trim().is_empty()
        && text.chars().count() <= max
        && !text
            .chars()
            .any(|c| c.is_control() && !matches!(c, '\t' | '\n' | '\r'))
}
impl Query {
    pub(super) fn valid(&self) -> bool {
        match self {
            Self::Catalog {
                project, search, ..
            } => {
                project.as_deref().is_none_or(token)
                    && search.as_deref().is_none_or(|s| valid_text(s, 120))
            }
            Self::Choices { .. } | Self::Receipt { .. } => true,
            Self::Messages { thread_id, .. } => token(thread_id),
            Self::Prompt {
                thread_id,
                text,
                model,
                project,
                ..
            } => {
                valid_text(text, 4000)
                    && thread_id.as_deref().is_none_or(token)
                    && model.as_deref().is_none_or(token)
                    && project.as_deref().is_none_or(token)
                    && !(thread_id.is_some() && project.is_some())
            }
            Self::Interrupt {
                thread_id, text, ..
            } => token(thread_id) && text.as_deref().is_none_or(|s| valid_text(s, 3000)),
        }
    }
    pub(super) fn writes(&self) -> bool {
        matches!(self, Self::Prompt { .. } | Self::Interrupt { .. })
    }
}
#[derive(Clone, Copy, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Status {
    Running,
    Completed,
    Failed,
    Idle,
    Stopped,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Row {
    id: String,
    stream_id: Option<String>,
    title: String,
    status: Status,
    updated_at: u64,
    project: Option<String>,
    project_name: Option<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Catalog {
    chats: Vec<Row>,
    next: Option<u32>,
    total: u32,
    project_name: Option<String>,
    default_model: Option<String>,
    default_provider: Option<String>,
}
#[derive(Deserialize)]
struct Choice {
    id: String,
    title: String,
    provider: Option<String>,
    #[serde(default)]
    selected: bool,
}
#[derive(Deserialize)]
struct Choices {
    choices: Vec<Choice>,
    next: Option<u32>,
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
    title: Option<String>,
    status: Status,
    messages: Vec<Message>,
    before: Option<Cursor>,
    stream_id: Option<String>,
    revision: String,
    project: Option<String>,
    project_name: Option<String>,
    model: Option<String>,
    provider: Option<String>,
}
struct Seen {
    revision: String,
    stamp: Uuid,
    ticket: Option<Uuid>,
    stream: Option<String>,
}
#[derive(Default)]
struct State {
    ids: HashMap<String, String>,
    projects: HashMap<String, String>,
    models: HashMap<String, String>,
    create: Option<Uuid>,
    seen: HashMap<String, Seen>,
    receipts: VecDeque<(Uuid, receipts::Record)>,
}

fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 256 && !id.chars().any(char::is_control)
}

pub(super) struct Session {
    key: hmac::Key,
    state: Mutex<State>,
    journal: Option<receipts::Journal>,
}

fn selected(map: &HashMap<String, String>, key: Option<String>) -> Result<Option<String>, u16> {
    key.map(|key| map.get(&key).cloned().ok_or(409u16))
        .transpose()
}
fn decode<T: serde::de::DeserializeOwned>(data: Value) -> Result<T, u16> {
    if data.is_null() {
        return Err(409);
    }
    serde_json::from_value(data).map_err(|_| 503)
}
fn label(s: Option<&str>) -> Option<String> {
    s.map(clean).filter(|v| !v.is_empty())
}

impl Session {
    pub(super) fn new() -> Self {
        Self {
            key: hmac::Key::new(hmac::HMAC_SHA256, Uuid::new_v4().as_bytes()),
            state: Mutex::default(),
            journal: None,
        }
    }
    fn row(
        &self,
        link: &TaskLink,
        row: Row,
        state: &mut State,
        scope: Option<&str>,
    ) -> Result<Value, u16> {
        if scope.is_some() && scope != row.project.as_deref() {
            return Err(403);
        }
        if !valid_id(&row.id) {
            return Err(503);
        }
        let id = handle(&self.key, json!(["thread", row.id]));
        state.ids.insert(id.clone(), row.id);
        Ok(
            json!({"threadId":id,"title":clean(&row.title),"updatedAt":row.updated_at,"status":row.status,
            "taskThreadId":browser_task(link,row.stream_id.as_deref()),"projectName":label(row.project_name.as_deref())}),
        )
    }
    pub(super) async fn answer(
        &self,
        link: &TaskLink,
        query: Query,
        control: bool,
        scope: Option<&str>,
        live: &(impl Fn() -> bool + Sync),
    ) -> Result<Value, u16> {
        if !query.valid() {
            return Err(400);
        }
        if !control
            && (query.writes()
                || matches!(query, Query::Receipt { .. })
                || matches!(
                    query,
                    Query::Choices {
                        kind: ChoiceKind::Models,
                        ..
                    }
                ))
        {
            return Err(403);
        }
        let browser = link.browser_threads.is_some();
        if browser && matches!(query, Query::Interrupt { .. }) {
            return Err(403);
        }
        let ask = |mut input: Value| {
            input["scope"] = json!(scope);
            input["browser"] = json!(browser);
            link.host.request(HOST_DEVICE_CHAT, input)
        };
        match query {
            Query::Receipt { ticket } => Ok(self.receipt(ticket)),
            Query::Catalog {
                offset,
                search,
                project,
            } => {
                let project = selected(&util::lock(&self.state).projects, project)?;
                let reply=ask(json!({"op":"catalog","offset":offset.unwrap_or(0),"search":search,"project":project})).await.map_err(|_|503u16)?;
                let data: Catalog = decode(reply)?;
                if data.chats.len() > 40 {
                    return Err(503);
                }
                let mut s = util::lock(&self.state);
                let rows = data
                    .chats
                    .into_iter()
                    .map(|r| self.row(link, r, &mut s, scope))
                    .collect::<Result<Vec<_>, _>>()?;
                let ticket = control.then(|| *s.create.get_or_insert_with(Uuid::new_v4));
                Ok(
                    json!({"chats":rows,"next":data.next,"total":data.total,"createTicket":ticket,
                    "projectName":label(data.project_name.as_deref()),
                    "defaultModel":label(data.default_model.as_deref()),
                    "defaultProvider":label(data.default_provider.as_deref())}),
                )
            }
            Query::Choices { kind, offset } => {
                let reply = ask(json!({"op":"choices","kind":kind,"offset":offset.unwrap_or(0)}))
                    .await
                    .map_err(|_| 503u16)?;
                let data: Choices = decode(reply)?;
                if data.choices.len() > 40 {
                    return Err(503);
                }
                let mut s = util::lock(&self.state);
                let projects = matches!(kind, ChoiceKind::Projects);
                let map = if projects {
                    &mut s.projects
                } else {
                    &mut s.models
                };
                let mut choices = vec![];
                for item in data.choices {
                    if projects && scope.is_some_and(|v| v != item.id) {
                        return Err(403);
                    }
                    if item.id.len() != 64 || !item.id.bytes().all(|c| c.is_ascii_hexdigit()) {
                        return Err(503);
                    }
                    let key = handle(&self.key, json!([kind, item.id]));
                    map.insert(key.clone(), item.id);
                    choices.push(json!({"key":key,"title":clean(&item.title),"provider":label(item.provider.as_deref()),"selected":item.selected}));
                }
                Ok(json!({"choices":choices,"next":data.next}))
            }

            Query::Messages {
                thread_id,
                before,
                known,
            } => {
                let id = util::lock(&self.state)
                    .ids
                    .get(&thread_id)
                    .cloned()
                    .ok_or(409u16)?;
                let older = before.is_some();
                let reply = ask(json!({"op":"read","id":id,"before":before}))
                    .await
                    .map_err(|_| 503u16)?;
                let page: Page = decode(reply)?;
                if scope.is_some() && page.project.as_deref() != scope {
                    return Err(403);
                }
                if page.revision.len() != 64
                    || !page.revision.bytes().all(|c| c.is_ascii_hexdigit())
                    || page.messages.len() > 40
                    || page.messages.iter().any(|m| m.text.len() > 36000)
                {
                    return Err(503);
                }
                let mut s = util::lock(&self.state);
                let running = page.status == Status::Running;
                let stream = page
                    .stream_id
                    .filter(|id| running && !id.is_empty() && id.len() <= 256);
                let task = browser_task(link, stream.as_deref());
                let writable = control && (!running || (!browser && stream.is_some()));
                if older
                    && !s
                        .seen
                        .get(&thread_id)
                        .is_some_and(|v| Some(v.stamp) == known && v.revision == page.revision)
                {
                    return Err(409);
                }
                let seen = s.seen.get(&thread_id).filter(|v| {
                    !older
                        && v.revision == page.revision
                        && v.stream == stream
                        && v.ticket.is_some() == writable
                });
                if seen.is_some_and(|v| Some(v.stamp) == known) {
                    return Ok(json!({"unchanged":true}));
                }
                let stamp = seen.map(|v| v.stamp).unwrap_or_else(Uuid::new_v4);
                // A live answer changes constantly. Its interrupt ticket is
                // for this stream, independent of which token last arrived.
                let ticket = (!older && writable).then(|| {
                    let same_run = s
                        .seen
                        .get(&thread_id)
                        .filter(|v| running && v.stream == stream);
                    seen.or(same_run)
                        .and_then(|v| v.ticket)
                        .unwrap_or_else(Uuid::new_v4)
                });
                if !older && seen.is_none() {
                    s.seen.insert(
                        thread_id,
                        Seen {
                            stamp,
                            revision: page.revision,
                            ticket,
                            stream,
                        },
                    );
                }
                Ok(
                    json!({"messages":page.messages,"before":page.before,"status":page.status,
                    "title":label(page.title.as_deref()),"ticket":ticket,"stamp":stamp,"taskThreadId":task,"projectName":label(page.project_name.as_deref()),
                    "model":label(page.model.as_deref()),"provider":label(page.provider.as_deref())}),
                )
            }
            Query::Prompt {
                thread_id,
                ticket,
                text,
                model,
                project,
            } => {
                let mut input = json!({"op":"send","text":text.trim()});
                {
                    let mut s = util::lock(&self.state);
                    let model = selected(&s.models, model)?;
                    let project = selected(&s.projects, project)?;
                    input["model"] = json!(model);
                    input["project"] = json!(project);
                    if let Some(id) = &thread_id {
                        input["id"] = json!(s.ids.get(id).ok_or(409u16)?);
                        let seen = s
                            .seen
                            .get_mut(id)
                            .filter(|v| v.ticket == Some(ticket) && v.stream.is_none())
                            .ok_or(409u16)?;
                        seen.ticket = None;
                        input["revision"] = json!(seen.revision);
                    } else {
                        if s.create != Some(ticket) {
                            return Err(409);
                        }
                        s.create = None;
                    }
                }
                let mut flight = self.begin(ticket, input["id"].as_str().map(str::to_owned))?;
                if !live() {
                    flight.reject();
                    return Err(403);
                }
                let reply = ask(input).await.map_err(|_| 503u16)?;
                if let Some(reason) = reply["reason"].as_str().filter(|s| {
                    matches!(*s, "changed" | "provider" | "project" | "busy" | "storage")
                }) {
                    flight.reject();
                    return Ok(json!({"ok":false,"reason":reason}));
                }
                let row: Row = decode(reply)?;
                let (id, status) = (row.id.clone(), row.status);
                let chat = self.row(link, row, &mut util::lock(&self.state), scope)?;
                if thread_id.is_some_and(|id| chat["threadId"] != id) {
                    return Err(503);
                }
                flight.accept_chat(id, status);
                Ok(json!({"ok":true,"chat":chat}))
            }
            Query::Interrupt {
                thread_id,
                ticket,
                text,
            } => {
                let (id, stream) = {
                    let mut s = util::lock(&self.state);
                    let id = s.ids.get(&thread_id).cloned().ok_or(409u16)?;
                    let seen = s
                        .seen
                        .get_mut(&thread_id)
                        .filter(|v| v.ticket == Some(ticket))
                        .ok_or(409u16)?;
                    let stream = seen.stream.clone().ok_or(409u16)?;
                    seen.ticket = None;
                    (id, stream)
                };
                let mut flight = self.begin(ticket, Some(id.clone()))?;
                flight.reject();
                // A desktop run may have ended, moved to another project or
                // been replaced by a new turn since the phone last saw it.
                let page: Page = decode(
                    ask(json!({"op":"read","id":id}))
                        .await
                        .map_err(|_| 503u16)?,
                )?;
                if page.status != Status::Running
                    || page.stream_id.as_ref() != Some(&stream)
                    || (scope.is_some() && page.project.as_deref() != scope)
                {
                    return Err(409);
                }
                if !live() {
                    return Err(403);
                }
                let action = if text.is_some() { "steer" } else { "stop" };
                flight.dispatch();
                let result = link
                    .host
                    .request(
                        HOST_COMMAND,
                        json!({"kind":"chat","id":stream,"action":action,"text":text}),
                    )
                    .await
                    .map_err(|_| 503u16)?;
                if result != true {
                    if result == false {
                        flight.reject();
                    }
                    return Err(409);
                }
                flight.accept_interrupt();
                Ok(json!({"ok":true}))
            }
        }
    }
}
