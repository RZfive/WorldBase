//! A desktop can explicitly share a live task list with one certificate.
//! This is a separate route on the existing mutual TLS transport. A group
//! membership, a project URL or an invitation never grants task access.
//! There is no general-purpose host request, path, shell or RPC forwarding.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use uuid::Uuid;

use super::{util, Channel, LanError, PeerChannel, PeerLink, PeerRequest, PeerResponse};
use crate::bridge::HostBridge;
mod device_chats;
mod web_chats;
pub use device_chats::HOST_DEVICE_CHAT;
pub use web_chats::HOST_WEB_CHAT;

pub(super) const PATH: &str = "/api/online-groups/task-link/v1";
pub const HOST_LIST: &str = "taskLink.list";
pub const HOST_COMMAND: &str = "taskLink.command";
pub const HOST_ROOMS: &str = "taskLink.rooms";
pub const HOST_HISTORY: &str = "taskLink.history";
const MAX_ROOMS: usize = 500;
const MAX_MEMBERS: usize = 128;
pub const ROOM_PAGE_SIZE: usize = 30;

/// Only official channels install a second, online authorization check. Even
/// a valid server grant has no effect without a matching native host grant.
#[async_trait::async_trait]
pub trait TaskAuthority: Send + Sync {
    /// Only a native desktop with persisted, certificate-bound consent can
    /// install an on-demand session. Legacy and LAN channels never do this.
    async fn activate_trusted(&self, _peer: &str, _code: &str, _version: &str) -> bool {
        false
    }
    async fn current(&self, peer: &str, version: &str) -> bool;
    async fn disconnect(&self, peer: &str, version: &str);
    fn receipt_dir(&self) -> &std::path::Path;
    /// Encrypted, short-lived web controls have a separate native grant.
    async fn browser_request(&self, _frame: Value) -> Option<String> {
        None
    }
}

pub fn project_scope(id: &str) -> String {
    format!("{:x}", Sha256::digest(id.as_bytes()))
}
const LIFETIME: Duration = Duration::from_secs(3600);
const MAX_TASKS: usize = 2000;

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum Kind {
    Chat,
    Schedule,
    Bot,
    Project,
    Studio,
    Canvas,
    Video,
    Terminal,
    Group,
    Team,
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum Status {
    Running,
    Queued,
    Ready,
    Paused,
    Failed,
    Completed,
    Stopped,
    Retrying,
    Idle,
    Waiting,
    Starting,
    Stopping,
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum Action {
    Stop,
    Steer,
    Run,
    Pause,
    Resume,
    Start,
    Approve,
    Deny,
}

impl Kind {
    fn allows(self, action: Action) -> bool {
        matches!(
            (self, action),
            (Kind::Chat | Kind::Group, Action::Stop | Action::Steer)
                | (Kind::Bot, Action::Pause | Action::Resume | Action::Run)
                | (Kind::Schedule, Action::Run)
                | (Kind::Team, Action::Approve | Action::Deny)
                | (Kind::Project, Action::Start | Action::Stop)
        )
    }
}

// Private host ids, including chat session ids, never leave the desktop.
// Deliberately project fields instead of filtering arbitrary task objects.
#[derive(Deserialize)]
struct HostRow {
    kind: Kind,
    id: String,
    title: String,
    status: Status,
    #[serde(default)]
    actions: Vec<Action>,
    review: Option<String>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Row {
    kind: Kind,
    title: String,
    status: Status,
    actions: Vec<Action>,
    #[serde(skip_serializing_if = "Option::is_none")]
    review: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    ticket: Option<String>,
    // Only the desktop's browser projection can produce this identifier.
    #[serde(skip_deserializing, skip_serializing_if = "Option::is_none")]
    thread_id: Option<String>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Snapshot {
    control: bool,
    // None is a pre-chat desktop or a non-account channel. False is an
    // up-to-date desktop with a task-only consent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    share_chats: Option<bool>,
    #[serde(default)]
    share_rooms: bool,
    #[serde(default)]
    share_team: bool,
    remaining_seconds: u64,
    tasks: Vec<Row>,
    truncated: bool,
}

// Only a separate, affirmative desktop choice can release these fields.
// Room tickets live in their own namespace and can never be used to command.
#[derive(Deserialize)]
struct HostRoom {
    id: String,
    title: String,
    count: usize,
    running: bool,
}
#[derive(Serialize, Deserialize)]
struct Room {
    ticket: String,
    title: String,
    count: usize,
    running: bool,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Directory {
    remaining_seconds: u64,
    rooms: Vec<Room>,
    truncated: bool,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RoomPage {
    #[serde(default)]
    remaining_seconds: u64,
    title: String,
    running: bool,
    members: Vec<String>,
    messages: Vec<RoomMessage>,
    before: Option<i64>,
}
#[derive(Serialize, Deserialize)]
struct RoomMessage {
    member: Option<String>,
    text: String,
    time: Option<String>,
    #[serde(default)]
    truncated: bool,
}

impl RoomPage {
    fn sanitize(&mut self) {
        self.title = clean(&self.title);
        self.members.truncate(MAX_MEMBERS);
        self.members.iter_mut().for_each(|m| *m = clean(m));
        self.messages.truncate(ROOM_PAGE_SIZE);
        for line in &mut self.messages {
            line.member = line.member.as_deref().map(clean);
            line.time = line.time.as_deref().map(clean);
            if let Some((end, _)) = line.text.char_indices().nth(6000) {
                line.text.truncate(end);
                line.truncated = true;
            }
        }
    }
}

struct Target {
    kind: Kind,
    id: String,
    actions: Vec<Action>,
}

struct Grant {
    generation: Uuid,
    chats: Option<Arc<device_chats::Session>>,
    project: Option<String>,
    id: String,
    name: String,
    code: String,
    control: bool,
    share_team: bool,
    issued: Instant,
    expires: std::time::SystemTime,
    tickets: HashMap<String, Target>,
    rooms: Option<HashMap<String, String>>,
}

impl Grant {
    fn remaining(&self) -> u64 {
        let wall = self
            .expires
            .duration_since(std::time::SystemTime::now())
            .unwrap_or_default();
        LIFETIME
            .saturating_sub(self.issued.elapsed())
            .min(wall)
            .as_secs()
    }
    fn accepts(&self, request: &PeerRequest) -> bool {
        self.remaining() > 0
            && request.peer_id == self.id
            && request.sender_safety_code.as_deref() == Some(self.code.as_str())
    }
    fn info(&self) -> Value {
        json!({"peerId":self.id,"name":self.name,"safetyCode":self.code,
            "shareChats":self.chats.is_some(),
            "version":self.generation,"project":self.project,
            "control":self.control,"shareRooms":self.rooms.is_some(),"shareTeam":self.share_team,"remainingSeconds":self.remaining()})
    }
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
enum Query {
    List,
    PhoneChat {
        query: device_chats::Query,
    },
    // Legacy task monitors do not know how to render full disclosures.
    // Only a newer phone that explicitly requests them can receive them.
    ListWithTeam {
        // This is a display capability only. It never grants task control.
        #[serde(
            rename = "teamTurnConsent",
            default,
            skip_serializing_if = "std::ops::Not::not"
        )]
        team_turn_consent: bool,
    },
    Rooms,
    Room {
        ticket: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        before: Option<i64>,
    },
    Disconnect,
    Receipt {
        ticket: String,
    },
    Command {
        ticket: String,
        action: Action,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        text: Option<String>,
    },
}

fn clean(value: &str) -> String {
    value
        .chars()
        .filter(|ch| {
            !ch.is_control() && !matches!(ch,'\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
        })
        .take(120)
        .collect::<String>()
        .trim()
        .to_owned()
}

// Never truncate a disclosure or attach it to a different kind of task.
fn valid_review(review: Option<&str>) -> bool {
    review.is_some_and(|s| {
        !s.trim().is_empty()
            && s.len() <= 65536
            && s.chars().all(|c| {
                (!c.is_control() || matches!(c, '\t' | '\n' | '\r'))
                    && !matches!(c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
            })
    })
}

fn failure(status: u16) -> PeerResponse {
    PeerResponse {
        status,
        body: json!({"ok":false}),
    }
}

fn ok(body: Value) -> PeerResponse {
    PeerResponse { status: 200, body }
}

/// Only a desktop channel gets a task host. The phone has only 'request'.
pub(super) struct TaskLink {
    host: Arc<dyn HostBridge>,
    pub(super) authority: Option<Arc<dyn TaskAuthority>>,
    grant: Mutex<Option<Grant>>,
    busy: tokio::sync::Mutex<()>,
    browser_threads: Option<ring::hmac::Key>,
}

impl TaskLink {
    pub(super) fn new(host: Arc<dyn HostBridge>) -> Self {
        Self {
            host,
            authority: None,
            grant: Mutex::default(),
            busy: tokio::sync::Mutex::new(()),
            browser_threads: None,
        }
    }
    pub(super) fn revoke(&self) {
        *util::lock(&self.grant) = None;
    }

    pub(super) fn revoke_peer(&self, id: &str) {
        let mut slot = util::lock(&self.grant);
        if slot.as_ref().is_some_and(|g| g.id == id) {
            *slot = None;
        }
    }

    // This function runs on the local host control path only. It is not
    // reachable from a peer request. Require the code actually displayed.
    pub(super) fn manage(&self, channel: &Channel, params: &Value) -> Result<Value, LanError> {
        let invalid = || LanError::Internal {
            message: "Device identity unavailable or changed".into(),
        };
        match params["op"].as_str() {
            Some("grant") => {
                let id = params["peerId"].as_str().ok_or_else(invalid)?;
                let control = params["control"].as_bool().ok_or_else(invalid)?;
                let peer = channel
                    .peers()
                    .into_iter()
                    .find(|p| {
                        p.peer.instance_id == id
                            && p.link == PeerLink::Secure
                            && p.peer.instance_id != channel.identity().instance_id
                    })
                    .ok_or_else(invalid)?;
                let code = peer
                    .safety_code
                    .filter(|code| {
                        !code.is_empty() && Some(code.as_str()) == params["safetyCode"].as_str()
                    })
                    .ok_or_else(invalid)?;
                let known = channel.known(id).ok_or_else(invalid)?;
                if code != known.safety_code {
                    return Err(invalid());
                }
                let (generation, expires, project) = if self.authority.is_some() {
                    let version = params["version"]
                        .as_str()
                        .and_then(|s| Uuid::parse_str(s).ok())
                        .ok_or_else(invalid)?;
                    let until = params["expiresAt"].as_u64().ok_or_else(invalid)?;
                    let expiry = std::time::UNIX_EPOCH
                        .checked_add(Duration::from_secs(until))
                        .ok_or_else(invalid)?;
                    if expiry <= std::time::SystemTime::now() {
                        return Err(invalid());
                    }
                    (
                        version,
                        expiry,
                        params["project"].as_str().map(String::from),
                    )
                } else {
                    (
                        Uuid::new_v4(),
                        std::time::SystemTime::now() + LIFETIME,
                        None,
                    )
                };
                let chats = match &self.authority {
                    Some(authority) if params["shareChats"] == true && control => {
                        let host = channel.identity();
                        let peer = channel.connect_peer_fingerprint(id).ok_or_else(invalid)?;
                        let scope = project_scope(
                            &json!([
                                host.instance_id,
                                host.fingerprint,
                                id,
                                peer,
                                generation,
                                project,
                            ])
                            .to_string(),
                        );
                        let session = device_chats::Session::phone(authority.receipt_dir(), scope)
                            .map_err(|_| LanError::Internal {
                                message: "Phone receipt storage unavailable".into(),
                            })?;
                        Some(Arc::new(session))
                    }
                    Some(_) if params["shareChats"] == true => {
                        Some(Arc::new(device_chats::Session::new()))
                    }
                    _ => None,
                };
                let grant = Grant {
                    generation,
                    chats,
                    project,
                    id: id.into(),
                    name: clean(&peer.peer.display_name),
                    code,
                    control,
                    share_team: control && params["shareTeam"] == Value::Bool(true),
                    issued: Instant::now(),
                    expires,
                    tickets: HashMap::new(),
                    rooms: (params["shareRooms"] == Value::Bool(true)).then(HashMap::new),
                };
                let info = grant.info();
                *util::lock(&self.grant) = Some(grant);
                Ok(info)
            }
            Some("status") => {
                let mut slot = util::lock(&self.grant);
                if let Some(g) = slot.as_ref() {
                    if g.remaining() > 0
                        && channel
                            .known(&g.id)
                            .is_some_and(|p| p.safety_code == g.code)
                    {
                        return Ok(g.info());
                    }
                    *slot = None;
                }
                Ok(Value::Null)
            }
            Some("revoke") => {
                self.revoke();
                Ok(Value::Null)
            }
            _ => Err(invalid()),
        }
    }

    pub(super) async fn answer(&self, req: PeerRequest) -> PeerResponse {
        if req.method != "POST" || req.access_token.is_some() {
            return failure(403);
        }
        // Activate only on a fresh directory read. A command, ticket, room
        // fetch or receipt must never create or replace a controller slot.
        if let (Some(authority), Some(code), Some(body)) = (
            &self.authority,
            req.sender_safety_code.as_deref(),
            req.body.as_ref().and_then(Value::as_object),
        ) {
            let op = body.get("op").and_then(Value::as_str);
            let with_consent_flag = op == Some("listWithTeam")
                && body.len() == 3
                && body.get("teamTurnConsent").is_some_and(Value::is_boolean);
            if (body.len() == 2 || with_consent_flag)
                && matches!(op, Some("list" | "listWithTeam" | "rooms"))
            {
                let Some(version) = body.get("grantVersion").and_then(Value::as_str) else {
                    return failure(403);
                };
                let Ok(wanted) = Uuid::parse_str(version) else {
                    return failure(403);
                };
                let active = util::lock(&self.grant)
                    .as_ref()
                    .is_some_and(|g| g.generation == wanted && g.accepts(&req));
                if !active
                    && !authority
                        .activate_trusted(&req.peer_id, code, version)
                        .await
                {
                    return failure(403);
                }
            }
        }
        let (generation, share_team) = {
            let slot = util::lock(&self.grant);
            let Some(g) = slot.as_ref().filter(|g| g.accepts(&req)) else {
                return failure(403);
            };
            (g.generation, g.control && g.share_team)
        };
        let mut body = req.body.unwrap_or_default();
        if self.authority.is_some() {
            let version = body.as_object_mut().and_then(|m| m.remove("grantVersion"));
            if version != Some(json!(generation)) {
                return failure(403);
            }
        }
        let Ok(op) = serde_json::from_value::<Query>(body) else {
            return failure(400);
        };
        if let Some(authority) = &self.authority {
            if !authority
                .current(&req.peer_id, &generation.to_string())
                .await
            {
                return failure(403);
            }
        }
        if matches!(op, Query::Disconnect) {
            {
                let mut slot = util::lock(&self.grant);
                if !slot.as_ref().is_some_and(|g| g.generation == generation) {
                    return failure(403);
                }
                *slot = None;
            }
            if let Some(authority) = &self.authority {
                authority
                    .disconnect(&req.peer_id, &generation.to_string())
                    .await;
            }
            return ok(json!({"ok":true}));
        }
        // Receipts can be read while the host callback is still running. The
        // native generation, authenticated phone and task ticket form the key.
        let receipt_path = |ticket: &str| {
            self.authority.as_ref().map(|authority| {
                let key = project_scope(&format!("{}-{}-{}", generation, req.peer_id, ticket));
                authority.receipt_dir().join(key)
            })
        };
        if let Query::Receipt { ticket } = &op {
            if Uuid::parse_str(ticket).is_err() {
                return failure(400);
            }
            let Some(path) = receipt_path(ticket) else {
                return failure(403);
            };
            let saved = super::storage::read(&path)
                .ok()
                .and_then(|s| serde_json::from_slice::<Value>(&s).ok());
            let status = match saved {
                Some(v) if v["ok"] == true => "accepted",
                Some(v) if v["rejected"] == true => "rejected",
                Some(_) => "pending",
                None => "unknown",
            };
            return ok(json!({"status":status}));
        }
        // A chat receipt is a local lookup. Let it report "pending" while
        // the original write holds the slot, with all grant checks below.
        let _busy = match &op {
            Query::PhoneChat {
                query: device_chats::Query::Receipt { .. },
            } => None,
            _ => match self.busy.try_lock() {
                Ok(guard) => Some(guard),
                Err(_) => return failure(409),
            },
        };
        let valid = |g: &Grant| g.generation == generation && g.remaining() > 0;
        match op {
            Query::Disconnect | Query::Receipt { .. } => unreachable!(),
            Query::PhoneChat { query } => {
                let (chats, control, scope) = {
                    let slot = util::lock(&self.grant);
                    let Some(g) = slot.as_ref().filter(|g| valid(g)) else {
                        return failure(403);
                    };
                    let Some(chats) = g.chats.clone().filter(|_| self.authority.is_some()) else {
                        return failure(403);
                    };
                    (chats, g.control, g.project.clone())
                };
                let live = || {
                    util::lock(&self.grant).as_ref().is_some_and(|g| {
                        valid(g) && g.chats.as_ref().is_some_and(|c| Arc::ptr_eq(c, &chats))
                    })
                };
                let result = chats
                    .answer(self, query, control, scope.as_deref(), &live)
                    .await;
                if !live() {
                    return failure(403);
                }
                match result {
                    Ok(body) if body.to_string().len() <= device_chats::MAX_REPLY => ok(body),
                    Ok(_) => failure(503),
                    Err(code) => failure(code),
                }
            }
            Query::Rooms => {
                if !util::lock(&self.grant)
                    .as_ref()
                    .is_some_and(|g| valid(g) && g.rooms.is_some())
                {
                    return failure(403);
                }
                let Ok(data) = self.host.request(HOST_ROOMS, json!({})).await else {
                    return failure(503);
                };
                let Ok(rows) = serde_json::from_value::<Vec<HostRoom>>(data) else {
                    return failure(503);
                };
                let mut slot = util::lock(&self.grant);
                let Some(g) = slot.as_mut().filter(|g| valid(g)) else {
                    return failure(403);
                };
                let Some(handles) = g.rooms.as_mut() else {
                    return failure(403);
                };
                handles.clear();
                let truncated = rows.len() > MAX_ROOMS;
                let mut rooms = Vec::new();
                for row in rows.into_iter().take(MAX_ROOMS) {
                    let title = clean(&row.title);
                    if row.id.is_empty() || row.id.len() > 1024 || title.is_empty() {
                        continue;
                    }
                    let ticket = Uuid::new_v4().to_string();
                    handles.insert(ticket.clone(), row.id);
                    rooms.push(Room {
                        ticket,
                        title,
                        count: row.count,
                        running: row.running,
                    });
                }
                ok(json!(Directory {
                    rooms,
                    truncated,
                    remaining_seconds: g.remaining()
                }))
            }
            Query::Room { ticket, before } => {
                if matches!(before, Some(n) if n <= 0) {
                    return failure(400);
                }
                let id = {
                    let slot = util::lock(&self.grant);
                    let Some(rooms) = slot
                        .as_ref()
                        .filter(|g| valid(g))
                        .and_then(|g| g.rooms.as_ref())
                    else {
                        return failure(403);
                    };
                    let Some(id) = rooms.get(&ticket) else {
                        return failure(409);
                    };
                    id.clone()
                };
                let Ok(data) = self
                    .host
                    .request(HOST_HISTORY, json!({"id":id, "before":before}))
                    .await
                else {
                    return failure(503);
                };
                let Ok(mut page) = serde_json::from_value::<RoomPage>(data) else {
                    return failure(409);
                };
                page.sanitize();
                let slot = util::lock(&self.grant);
                let Some(g) = slot.as_ref().filter(|g| valid(g)) else {
                    return failure(403);
                };
                page.remaining_seconds = g.remaining();
                ok(json!(page))
            }
            Query::List | Query::ListWithTeam { .. } => {
                let (include_team, params) = match op {
                    Query::ListWithTeam { team_turn_consent } if share_team => {
                        let mut params = json!({"shareTeam":true});
                        if team_turn_consent {
                            params["teamTurnConsent"] = json!(true);
                        }
                        (true, params)
                    }
                    _ => (false, json!({})),
                };
                let Ok(data) = self.host.request(HOST_LIST, params).await else {
                    return failure(503);
                };
                let Ok(rows) = serde_json::from_value::<Vec<HostRow>>(data) else {
                    return failure(503);
                };
                let mut slot = util::lock(&self.grant);
                let Some(g) = slot.as_mut().filter(|g| valid(g)) else {
                    return failure(403);
                };
                g.tickets.clear();
                let rows: Vec<_> = rows
                    .into_iter()
                    .filter(|row| {
                        g.project.as_ref().is_none_or(|scope| {
                            row.kind == Kind::Project && &project_scope(&row.id) == scope
                        })
                    })
                    .filter(|row| {
                        row.kind != Kind::Team
                            || (include_team
                                && g.share_team
                                && g.control
                                && row.status == Status::Waiting
                                && valid_review(row.review.as_deref()))
                    })
                    .collect();
                let truncated = rows.len() > MAX_TASKS;
                let mut tasks = vec![];
                for mut row in rows.into_iter().take(MAX_TASKS) {
                    let title = clean(&row.title);
                    if row.id.is_empty() || row.id.len() > 1024 || title.is_empty() {
                        continue;
                    }
                    row.actions.retain(|&a| g.control && row.kind.allows(a));
                    // Separate from tickets: stable across list refreshes,
                    // scoped to one tab, and never inserted into a grant map.
                    let thread_id = self
                        .browser_threads
                        .as_ref()
                        .map(|key| web_chats::task_handle(key, row.kind, &row.id));
                    let ticket = if row.actions.is_empty() {
                        None
                    } else {
                        let key = Uuid::new_v4().to_string();
                        g.tickets.insert(
                            key.clone(),
                            Target {
                                kind: row.kind,
                                id: row.id,
                                actions: row.actions.clone(),
                            },
                        );
                        Some(key)
                    };
                    tasks.push(Row {
                        kind: row.kind,
                        title,
                        status: row.status,
                        actions: row.actions,
                        review: if row.kind == Kind::Team {
                            row.review
                        } else {
                            None
                        },
                        ticket,
                        thread_id,
                    });
                }
                ok(json!(Snapshot {
                    control: g.control,
                    share_chats: self.authority.as_ref().map(|_| g.chats.is_some()),
                    share_rooms: g.rooms.is_some(),
                    share_team: g.control && g.share_team,
                    remaining_seconds: g.remaining(),
                    tasks,
                    truncated
                }))
            }
            Query::Command {
                ticket,
                action,
                text,
            } => {
                let text = match (action, text) {
                    (Action::Steer, Some(s)) if !s.trim().is_empty() && s.len() <= 12000 => {
                        Some(s.trim().to_owned())
                    }
                    (Action::Steer, _) | (_, Some(_)) => return failure(400),
                    (_, None) => None,
                };
                // A random ticket identifies one immutable command and doubles
                // as its receipt id. A duplicate may read the outcome, never run.
                let receipt = receipt_path(&ticket);
                let digest = project_scope(&json!([action, text]).to_string());
                if let Some(path) = &receipt {
                    if let Ok(bytes) = super::storage::read(path) {
                        let saved: Value = serde_json::from_slice(&bytes).unwrap_or_default();
                        if saved["digest"] != digest {
                            return failure(409);
                        }
                        return if saved["ok"] == true {
                            ok(json!({"ok":true}))
                        } else {
                            failure(409)
                        };
                    }
                }
                let command = {
                    let mut slot = util::lock(&self.grant);
                    let Some(g) = slot.as_mut().filter(|g| valid(g) && g.control) else {
                        return failure(403);
                    };
                    // Atomically spend the ticket before the host sees the
                    // action. An indeterminate network result is never retried.
                    let Some(target) = g.tickets.remove(&ticket) else {
                        return failure(409);
                    };
                    if !target.actions.contains(&action)
                        || (target.kind == Kind::Team && !g.share_team)
                    {
                        return failure(403);
                    }
                    json!({"kind":target.kind,"id":target.id,"action":action,"text":text})
                };
                if let Some(path) = &receipt {
                    let pending = json!({"digest":digest,"ok":false});
                    if super::storage::write_private(path, pending.to_string().as_bytes()).is_err()
                    {
                        return failure(503);
                    }
                }
                let response = match self.host.request(HOST_COMMAND, command).await {
                    Ok(Value::Bool(true)) => ok(json!({"ok":true})),
                    Ok(_) => failure(409),
                    Err(_) => failure(503),
                };
                if response.status == 200 || response.status == 409 {
                    if let Some(path) = &receipt {
                        let done = json!({"digest":digest,"ok":response.status==200,"rejected":response.status==409});
                        let _ = super::storage::write_private(path, done.to_string().as_bytes());
                    }
                }
                response
            }
        }
    }
}

/// A distinct, memory-only ticket space for one verified browser tab.
/// The caller authenticates the envelope and checks the live web grant.
/// No phone ticket, LAN route, room, team review or arbitrary host operation
/// can be reached from this interface.
pub struct BrowserTasks {
    tasks: TaskLink,
    id: String,
    code: String,
    chats: Option<web_chats::Chats>,
}

impl BrowserTasks {
    pub fn new(
        host: Arc<dyn HostBridge>,
        id: Uuid,
        code: String,
        expires: std::time::SystemTime,
    ) -> Self {
        let mut tasks = TaskLink::new(host);
        tasks.browser_threads = Some(ring::hmac::Key::new(
            ring::hmac::HMAC_SHA256,
            Uuid::new_v4().as_bytes(),
        ));
        *util::lock(&tasks.grant) = Some(Grant {
            generation: id,
            chats: None,
            project: None,
            id: id.to_string(),
            name: "WorldBase Web".into(),
            code: code.clone(),
            control: true,
            share_team: false,
            issued: Instant::now(),
            expires,
            tickets: HashMap::new(),
            rooms: None,
        });
        Self {
            tasks,
            id: id.to_string(),
            code,
            chats: None,
        }
    }
    /// Only the desktop's separate consent dialog may enable text access.
    /// This is not part of the phone or task-link permission set.
    pub fn with_conversations(mut self) -> Self {
        self.chats = Some(web_chats::Chats::default());
        if let Some(grant) = util::lock(&self.tasks.grant).as_mut() {
            grant.chats = Some(Arc::new(device_chats::Session::new()));
        }
        self
    }
    pub fn revoke(&self) {
        self.tasks.revoke();
        if let Some(chats) = &self.chats {
            chats.clear();
        }
    }
    /// Only a live, already-approved browser can advance its short deadline.
    /// Do not replace the grant, repopulate tickets or renew a phone grant.
    pub fn renew(&self, expires: std::time::SystemTime) -> bool {
        let mut slot = util::lock(&self.tasks.grant);
        let Some(grant) = slot.as_mut().filter(|g| g.remaining() > 0) else {
            return false;
        };
        if expires <= std::time::SystemTime::now() {
            return false;
        }
        if expires > grant.expires {
            grant.issued = Instant::now();
        }
        grant.expires = expires;
        true
    }
    pub async fn answer(&self, body: Value) -> Value {
        if let Some(chats) = &self.chats {
            if body["op"] == "workspace" {
                let Ok(envelope) = serde_json::from_value::<device_chats::Envelope>(body) else {
                    return json!({"status":400});
                };
                if envelope.op != "workspace" {
                    return json!({"status":400});
                }
                let Ok(_guard) = self.tasks.busy.try_lock() else {
                    return json!({"status":409});
                };
                let session = util::lock(&self.tasks.grant)
                    .as_ref()
                    .filter(|g| g.control && g.remaining() > 0)
                    .and_then(|g| g.chats.clone());
                let Some(session) = session else {
                    return json!({"status":403});
                };
                let live = || {
                    util::lock(&self.tasks.grant).as_ref().is_some_and(|g| {
                        g.remaining() > 0
                            && g.chats.as_ref().is_some_and(|c| Arc::ptr_eq(c, &session))
                    })
                };
                let reply = session
                    .answer(&self.tasks, envelope.query, true, None, &live)
                    .await;
                if !live() {
                    return json!({"status":403});
                }
                return match reply {
                    Ok(data) if data.to_string().len() <= device_chats::MAX_REPLY => {
                        json!({"status":200,"result":data})
                    }
                    Ok(_) => json!({"status":503}),
                    Err(status) => json!({"status":status}),
                };
            }
            if matches!(
                body["op"].as_str(),
                Some("conversations" | "messages" | "prompt")
            ) {
                return chats.answer(&self.tasks, body).await;
            }
        }
        let allowed = matches!(
            serde_json::from_value::<Query>(body.clone()),
            Ok(Query::List
                | Query::Command {
                    action: Action::Stop | Action::Steer | Action::Pause | Action::Resume,
                    ..
                })
        );
        if !allowed {
            return json!({"status":403});
        }
        let mut request = PeerRequest::post(&self.id, "", PATH, body);
        request.sender_safety_code = Some(self.code.clone());
        let mut reply = self.tasks.answer(request).await;
        if self.chats.is_some() && reply.status == 200 && reply.body["tasks"].is_array() {
            reply.body["conversations"] = Value::Bool(true);
            reply.body["workspace"] = Value::Bool(true);
        }
        if let Some(tasks) = reply.body["tasks"].as_array_mut() {
            // Only actionable task types are visible. Cap the projection so a
            // single response (including base64 and AEAD overhead) fits a frame.
            tasks.retain_mut(|task| {
                if let Some(actions) = task["actions"].as_array_mut() {
                    actions.retain(|a| {
                        matches!(a.as_str(), Some("stop" | "steer" | "pause" | "resume"))
                    });
                    return !actions.is_empty();
                }
                false
            });
            if tasks.len() > 40 {
                tasks.truncate(40);
                reply.body["truncated"] = Value::Bool(true);
            }
        }
        json!({"status":reply.status,"result":reply.body})
    }
}

/// A small projection for the device picker. Refreshing discovery should
/// not also transfer every group transcript to the UI.
pub fn devices(channel: &dyn PeerChannel) -> Value {
    let mut peers = Vec::new();
    for candidate in channel.peers() {
        let peer = candidate.peer;
        if candidate.link != PeerLink::Secure
            || peer.instance_id == channel.identity().instance_id
            || peer.hostname == "WorldBase Mobile"
            || peer
                .capabilities
                .iter()
                .any(|cap| cap == "hosted-groups-v1")
        {
            continue;
        }
        let Some(code) = candidate.safety_code else {
            continue;
        };
        if channel
            .known(&peer.instance_id)
            .is_some_and(|p| p.safety_code == code)
        {
            peers.push(json!({"peerId":peer.instance_id, "safetyCode":code,
                "name":clean(&peer.display_name), "hostname":clean(&peer.hostname)}));
        }
    }
    json!({"localCode":super::api::safety_code(&channel.identity().fingerprint),"devices":peers})
}

/// Phone client. Restrict the destination to an authenticated, visible
/// channel peer and pin the *displayed* identity through the whole request.
pub async fn request(channel: &dyn PeerChannel, input: &Value) -> Result<Value, &'static str> {
    let denied = if channel.is_connect() {
        "授权已失效，请在目标电脑左下角点头像，进入「用户设置」重新授权。"
    } else {
        "请在电脑的在线群聊「发现」中核对安全码并授权这台手机。"
    };
    let invalid = "任务请求无效，请刷新后重试。";
    let peer = input["peerId"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or(invalid)?;
    let code = input["safetyCode"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or(invalid)?;
    let op = serde_json::from_value::<Query>(input["request"].clone()).map_err(|_| invalid)?;
    if let Query::PhoneChat { query } = &op {
        if !channel.is_connect() || !query.valid() {
            return Err(invalid);
        }
    }
    let room_read = matches!(op, Query::Rooms | Query::Room { .. });
    let list = matches!(op, Query::List | Query::ListWithTeam { .. });
    let offline = if let Query::PhoneChat { query } = &op {
        if query.writes() {
            "未收到电脑回执，请先刷新对话核实结果，避免重复发送。"
        } else {
            "暂时无法读取电脑对话，请检查电脑是否在线。"
        }
    } else if room_read || list {
        "电脑暂时无法连接，请检查两端的中继。"
    } else {
        "未收到回执，请先在电脑上核实结果。"
    };
    if !channel.peers().iter().any(|p| {
        p.peer.instance_id == peer
            && p.link == PeerLink::Secure
            && p.safety_code.as_deref() == Some(code)
    }) || !channel
        .known(peer)
        .is_some_and(|known| known.safety_code == code)
    {
        return Err("设备身份未确认，请等候连接或重新核对安全码。");
    }
    let mut body = json!(op);
    if channel.is_connect() {
        let version = input["version"]
            .as_str()
            .and_then(|s| Uuid::parse_str(s).ok())
            .ok_or(invalid)?;
        body["grantVersion"] = json!(version);
    }
    let reply = channel
        .send(PeerRequest {
            method: "POST".into(),
            body: Some(body),
            timeout_ms: Some(15000),
            ..PeerRequest::get(peer, "", PATH)
        })
        .await
        .map_err(|_| offline)?;
    if !channel
        .known(peer)
        .is_some_and(|known| known.safety_code == code)
    {
        return Err(denied);
    }
    match reply.status {
        200 if matches!(op, Query::PhoneChat { .. }) => {
            if reply.body.to_string().len() > device_chats::MAX_REPLY || !reply.body.is_object() {
                return Err(invalid);
            }
            Ok(reply.body)
        }
        409 if matches!(op, Query::PhoneChat { .. }) => Err("对话或选项已变更，请刷新后再试。"),
        400 | 404 if matches!(op, Query::PhoneChat { .. }) => {
            Err("当前电脑不支持手机对话，请更新电脑端。")
        }
        200 if matches!(op, Query::Receipt { .. }) && channel.is_connect() => {
            let status = reply.body["status"]
                .as_str()
                .filter(|s| matches!(*s, "accepted" | "rejected" | "pending" | "unknown"))
                .ok_or(invalid)?;
            Ok(json!({"status":status}))
        }
        200 if matches!(op, Query::Rooms) => {
            let mut data: Directory = serde_json::from_value(reply.body).map_err(|_| invalid)?;
            if data.rooms.len() > MAX_ROOMS || data.remaining_seconds > 3600 {
                return Err(invalid);
            }
            for row in &mut data.rooms {
                row.title = clean(&row.title);
                if Uuid::parse_str(&row.ticket).is_err() {
                    return Err(invalid);
                }
            }
            Ok(json!(data))
        }
        200 if matches!(op, Query::Room { .. }) => {
            let mut data: RoomPage = serde_json::from_value(reply.body).map_err(|_| invalid)?;
            if data.remaining_seconds > 3600 || matches!(data.before,Some(n) if n <= 0) {
                return Err(invalid);
            }
            data.sanitize();
            Ok(json!(data))
        }
        200 if list => {
            let mut data: Snapshot = serde_json::from_value(reply.body).map_err(|_| invalid)?;
            if data.tasks.len() > MAX_TASKS || data.remaining_seconds > 3600 {
                return Err(invalid);
            }
            data.share_team &= data.control;
            for t in &mut data.tasks {
                if t.kind == Kind::Team {
                    if !data.share_team
                        || !matches!(op, Query::ListWithTeam { .. })
                        || t.status != Status::Waiting
                        || !valid_review(t.review.as_deref())
                    {
                        return Err(invalid);
                    }
                } else {
                    t.review = None;
                }
                t.title = clean(&t.title);
                t.actions.retain(|a| data.control && t.kind.allows(*a));
                if !t.actions.is_empty()
                    && !t
                        .ticket
                        .as_deref()
                        .is_some_and(|s| Uuid::parse_str(s).is_ok())
                {
                    return Err(invalid);
                }
            }
            Ok(json!(data))
        }
        200 if reply.body["ok"] == true => Ok(json!({"ok":true})),
        403 | 401 if room_read => Err("请在电脑上核对安全码并重新授权，勾选“共享本机助手群聊”。"),
        409 if room_read => Err("群聊或授权已变更，请返回列表重新选择。"),
        403 | 401 => Err(denied),
        404 => Err("请更新电脑端，当前版本不支持任务监看。"),
        409 => Err("任务状态已变更，请刷新后重新选择。"),
        _ => Err(offline),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bridge::NoHost;
    use tokio::sync::Notify;

    fn authorized(host: Arc<dyn HostBridge>) -> Arc<TaskLink> {
        let link = TaskLink::new(host);
        *util::lock(&link.grant) = Some(Grant {
            generation: Uuid::new_v4(),
            chats: None,
            project: None,
            id: "phone".into(),
            name: "mobile".into(),
            code: "abcd".into(),
            control: true,
            share_team: false,
            issued: Instant::now(),
            expires: std::time::SystemTime::now() + LIFETIME,
            tickets: HashMap::new(),
            rooms: None,
        });
        Arc::new(link)
    }

    fn listing() -> PeerRequest {
        PeerRequest {
            method: "POST".into(),
            sender_safety_code: Some("abcd".into()),
            body: Some(json!({"op":"list"})),
            ..PeerRequest::get("phone", "", PATH)
        }
    }

    #[tokio::test]
    async fn a_certificate_or_device_change_and_expiration_prevent_access() {
        let service = authorized(Arc::new(NoHost));
        let mut wrong = listing();
        wrong.sender_safety_code = Some("other".into());
        assert_eq!(service.answer(wrong).await.status, 403);
        let mut peer = listing();
        peer.peer_id = "other".into();
        assert_eq!(service.answer(peer).await.status, 403);
        let mut group = listing();
        group.access_token = Some("group".into());
        assert_eq!(service.answer(group).await.status, 403);
        let mut unknown = listing();
        unknown.body = Some(json!({"op":"grant","control":true}));
        assert_eq!(service.answer(unknown).await.status, 400);
        service.revoke_peer("other");
        assert!(util::lock(&service.grant).is_some());
        service.revoke_peer("phone");
        assert_eq!(service.answer(listing()).await.status, 403);
        let timed = authorized(Arc::new(NoHost));
        util::lock(&timed.grant).as_mut().unwrap().expires = std::time::SystemTime::now();
        assert_eq!(timed.answer(listing()).await.status, 403);
    }

    #[derive(Default)]
    struct BrowserHost(Mutex<Vec<Value>>);
    #[async_trait::async_trait]
    impl HostBridge for BrowserHost {
        async fn request(&self, kind: &str, payload: Value) -> Result<Value, String> {
            if kind == HOST_LIST {
                return Ok(json!([
                    {"kind":"chat","id":"private-id","title":"First","status":"running","actions":["steer","stop"]},
                    {"kind":"schedule","id":"private-cron","title":"Second","status":"ready","actions":["run"]},
                    {"kind":"team","id":"private-team","title":"Third","status":"waiting","actions":["approve"]}
                ]));
            }
            assert_eq!(kind, HOST_COMMAND);
            util::lock(&self.0).push(payload);
            Ok(json!(true))
        }
        async fn notify(&self, _: &str, _: Value) {}
    }

    #[tokio::test]
    async fn browser_thread_survives_refresh_but_is_not_a_ticket_or_a_phone_identifier() {
        let host = Arc::new(BrowserHost::default());
        let phone = authorized(host.clone());
        let tab = || {
            BrowserTasks::new(
                host.clone(),
                Uuid::new_v4(),
                "1234".into(),
                std::time::SystemTime::now() + Duration::from_secs(60),
            )
        };
        let browser = tab();
        let first = browser.answer(json!({"op":"list"})).await;
        let task = &first["result"]["tasks"][0];
        let thread = task["threadId"].as_str().unwrap();
        assert_eq!(thread.len(), 32);
        assert!(!first.to_string().contains("private-id"));
        let second = browser.answer(json!({"op":"list"})).await;
        let current = &second["result"]["tasks"][0];
        assert_eq!(current["threadId"], thread);
        assert_ne!(current["ticket"], task["ticket"]);
        let other = tab().answer(json!({"op":"list"})).await;
        assert_ne!(other["result"]["tasks"][0]["threadId"], thread);
        let command = |ticket: &Value| json!({"op":"command","action":"stop","ticket":ticket});
        for unusable in [
            &task["threadId"],
            &task["ticket"],
            &other["result"]["tasks"][0]["ticket"],
        ] {
            assert_eq!(browser.answer(command(unusable)).await["status"], 409);
        }
        let mobile = phone.answer(listing()).await;
        assert!(!mobile.body.to_string().contains("threadId"));
        assert_eq!(
            phone
                .answer(PeerRequest {
                    body: Some(command(&current["ticket"])),
                    ..listing()
                })
                .await
                .status,
            409
        );
        assert!(util::lock(&host.0).is_empty());
        assert!(browser.renew(std::time::SystemTime::now() + Duration::from_secs(300)));
        assert_eq!(
            browser.answer(command(&current["ticket"])).await["status"],
            200
        );
        assert_eq!(
            browser.answer(command(&current["ticket"])).await["status"],
            409
        );
        assert_eq!(util::lock(&host.0).len(), 1);
    }

    #[tokio::test]
    async fn renewing_a_live_tab_resets_only_its_clock_and_never_recreates_a_grant() {
        let host = Arc::new(BrowserHost::default());
        let phone = authorized(host.clone());
        let expires = std::time::SystemTime::now() + Duration::from_secs(50);
        let tab = BrowserTasks::new(host.clone(), Uuid::new_v4(), "code".into(), expires);
        let late = Instant::now() - (LIFETIME - Duration::from_secs(12));
        util::lock(&tab.tasks.grant).as_mut().unwrap().issued = late;
        util::lock(&phone.grant).as_mut().unwrap().issued = late;
        let extended = expires + Duration::from_secs(200);
        assert!(tab.renew(extended));
        let list = tab.answer(json!({"op":"list"})).await;
        assert!(list["result"]["remainingSeconds"].as_u64().unwrap() > 230);
        assert!(util::lock(&phone.grant).as_ref().unwrap().remaining() <= 12);
        tab.revoke();
        assert!(!tab.renew(extended));
        assert_eq!(tab.answer(json!({"op":"list"})).await["status"], 403);
        let expired = BrowserTasks::new(
            host,
            Uuid::new_v4(),
            "code".into(),
            std::time::SystemTime::now(),
        );
        assert!(!expired.renew(extended));
        assert_eq!(expired.answer(json!({"op":"list"})).await["status"], 403);
    }

    #[tokio::test]
    async fn browser_steering_is_scoped_to_one_tab_and_cannot_spend_mobile_tickets() {
        let host = Arc::new(BrowserHost::default());
        let phone = authorized(host.clone());
        let browser = BrowserTasks::new(
            host.clone(),
            Uuid::new_v4(),
            "1234".into(),
            std::time::SystemTime::now() + Duration::from_secs(30),
        );
        let list = browser.answer(json!({"op":"list"})).await;
        let tasks = list["result"]["tasks"].as_array().unwrap();
        assert_eq!(tasks.len(), 1);
        assert_eq!(tasks[0]["actions"], json!(["steer", "stop"]));
        assert!(!list.to_string().contains("private-"));
        let ticket = &tasks[0]["ticket"];
        for invalid in [
            json!({"op":"rooms"}),
            json!({"op":"listWithTeam"}),
            json!({"op":"listWithTeam","teamTurnConsent":true}),
            json!({"op":"command","action":"run","ticket":ticket}),
            json!({"op":"command","action":"approve","ticket":ticket}),
            json!({"op":"command","action":"steer","ticket":ticket,"text":"test","extra":true}),
        ] {
            assert_eq!(browser.answer(invalid).await["status"], 403);
        }
        let mobile = phone.answer(listing()).await;
        let steer = |ticket: &Value| json!({"op":"command","action":"steer","ticket":ticket,"text":"  用中文  "});
        let mobile_command = steer(&mobile.body["tasks"][0]["ticket"]);
        assert_eq!(browser.answer(mobile_command.clone()).await["status"], 409);
        assert_eq!(browser.answer(steer(ticket)).await["status"], 200);
        assert_eq!(browser.answer(steer(ticket)).await["status"], 409);
        assert_eq!(
            *util::lock(&host.0),
            [json!({"kind":"chat","id":"private-id","action":"steer","text":"用中文"})]
        );
        browser.revoke();
        assert_eq!(browser.answer(json!({"op":"list"})).await["status"], 403);
        assert_eq!(
            phone
                .answer(PeerRequest {
                    body: Some(mobile_command),
                    ..listing()
                })
                .await
                .status,
            200
        );
    }

    #[derive(Default)]
    struct ReviewHost(Mutex<Vec<Value>>);
    #[async_trait::async_trait]
    impl HostBridge for ReviewHost {
        async fn request(&self, kind: &str, payload: Value) -> Result<Value, String> {
            if kind == HOST_COMMAND {
                assert_eq!(
                    payload,
                    json!({"kind":"team","id":"hidden","action":"deny","text":null})
                );
                return Ok(json!(true));
            }
            assert_eq!(kind, HOST_LIST);
            util::lock(&self.0).push(payload);
            // Even if the host sends extras, an ordinary listing must omit
            // them. Reject incomplete disclosures instead of clipping them.
            Ok(json!([
                {"kind":"team","id":"hidden","title":"Codex","review":"check\nnote.md","status":"waiting","actions":["deny","approve","run"]},
                {"kind":"team","id":"invalid","title":"hidden","status":"waiting","actions":["approve"]},
                {"kind":"team","id":"large","title":"hidden","review":"x".repeat(65537),"status":"waiting","actions":["approve"]},
                {"kind":"team","id":"bidi","title":"hidden","review":"\u{202e}hidden","status":"waiting","actions":["approve"]},
                {"kind":"bot","id":"hidden","title":"Bot","review":"hidden","status":"ready","actions":["approve"]}
            ]))
        }
        async fn notify(&self, _: &str, _: Value) {}
    }

    #[tokio::test]
    async fn package_consent_requires_grant_and_capable_phone_then_one_action_only() {
        let service = authorized(Arc::new(ReviewHost::default()));
        let capable = || PeerRequest {
            body: Some(json!({"op":"listWithTeam"})),
            ..listing()
        };
        let ordinary = service.answer(capable()).await;
        assert_eq!(ordinary.body["tasks"].as_array().unwrap().len(), 1);
        assert_eq!(ordinary.body["tasks"][0]["actions"], json!([]));
        assert!(!ordinary.body.to_string().contains("hidden"));
        util::lock(&service.grant).as_mut().unwrap().share_team = true;
        let old = service.answer(listing()).await;
        assert_eq!(old.body["shareTeam"], true);
        assert_eq!(old.body["tasks"].as_array().unwrap().len(), 1);
        let allowed = service.answer(capable()).await;
        assert!(!allowed.body.to_string().contains("hidden"));
        assert_eq!(allowed.body["tasks"].as_array().unwrap().len(), 2);
        let row = &allowed.body["tasks"][0];
        assert_eq!(row["actions"], json!(["deny", "approve"]));
        assert_eq!(row["review"], "check\nnote.md");
        let decision = || PeerRequest {
            body: Some(json!({"op":"command","ticket":row["ticket"],"action":"deny"})),
            ..listing()
        };
        assert_eq!(service.answer(decision()).await.status, 200);
        assert_eq!(service.answer(decision()).await.status, 409);
        util::lock(&service.grant).as_mut().unwrap().control = false;
        let view = service.answer(capable()).await;
        assert_eq!(view.body["shareTeam"], false);
        assert_eq!(view.body["tasks"].as_array().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn turn_consent_capability_reaches_host_only_with_a_team_control_grant() {
        let host = Arc::new(ReviewHost::default());
        let service = authorized(host.clone());
        let send = |body| PeerRequest {
            body: Some(body),
            ..listing()
        };
        let capable = json!({"op":"listWithTeam","teamTurnConsent":true});
        let legacy = json!({"op":"listWithTeam"});
        let opted_out = json!({"op":"listWithTeam","teamTurnConsent":false});
        // The mobile client parses and reserializes Query before sending.
        for (input, wire) in [
            (&capable, &capable),
            (&legacy, &legacy),
            (&opted_out, &legacy),
        ] {
            let query = serde_json::from_value::<Query>(input.clone()).unwrap();
            assert_eq!(json!(query), *wire);
        }
        assert_eq!(service.answer(send(capable.clone())).await.status, 200);
        util::lock(&service.grant).as_mut().unwrap().share_team = true;
        for body in [legacy, opted_out, capable.clone()] {
            assert_eq!(service.answer(send(body)).await.status, 200);
        }
        let invalid = json!({"op":"listWithTeam","teamTurnConsent":"true"});
        assert_eq!(service.answer(send(invalid)).await.status, 400);
        util::lock(&service.grant).as_mut().unwrap().control = false;
        assert_eq!(service.answer(send(capable)).await.status, 200);
        assert_eq!(
            *util::lock(&host.0),
            [
                json!({}),
                json!({"shareTeam":true}),
                json!({"shareTeam":true}),
                json!({"shareTeam":true,"teamTurnConsent":true}),
                json!({}),
            ]
        );
    }

    #[derive(Default)]
    struct DelayedHost {
        started: Notify,
        released: Notify,
    }
    #[async_trait::async_trait]
    impl HostBridge for DelayedHost {
        async fn request(&self, _: &str, _: Value) -> Result<Value, String> {
            self.started.notify_one();
            self.released.notified().await;
            Ok(json!([{"id":"a","title":"private","kind":"chat","status":"running"}]))
        }
        async fn notify(&self, _: &str, _: Value) {}
    }

    #[tokio::test]
    async fn revoking_during_a_read_withholds_the_late_snapshot() {
        let host = Arc::new(DelayedHost::default());
        let service = authorized(host.clone());
        let reader = service.clone();
        let result = tokio::spawn(async move { reader.answer(listing()).await });
        host.started.notified().await;
        assert_eq!(service.answer(listing()).await.status, 409);
        service.revoke();
        host.released.notify_one();
        let reply = result.await.unwrap();
        assert_eq!(reply.status, 403);
        assert!(!reply.body.to_string().contains("private"));
    }
}
