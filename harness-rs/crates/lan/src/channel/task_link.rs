//! A desktop can explicitly share a live task list with one certificate.
//! This is a separate route on the existing mutual TLS transport. A group
//! membership, a project URL or an invitation never grants task access.
//! There is no general-purpose host request, path, shell or RPC forwarding.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use uuid::Uuid;

use super::{util, Channel, LanError, PeerChannel, PeerLink, PeerRequest, PeerResponse};
use crate::bridge::HostBridge;

pub(super) const PATH: &str = "/api/online-groups/task-link/v1";
pub const HOST_LIST: &str = "taskLink.list";
pub const HOST_COMMAND: &str = "taskLink.command";
pub const HOST_ROOMS: &str = "taskLink.rooms";
pub const HOST_HISTORY: &str = "taskLink.history";
const MAX_ROOMS: usize = 500;
const MAX_MEMBERS: usize = 128;
pub const ROOM_PAGE_SIZE: usize = 30;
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
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Snapshot {
    control: bool,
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
            "control":self.control,"shareRooms":self.rooms.is_some(),"shareTeam":self.share_team,"remainingSeconds":self.remaining()})
    }
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
enum Query {
    List,
    // Legacy task monitors do not know how to render full disclosures.
    // Only a newer phone that explicitly requests them can receive them.
    ListWithTeam,
    Rooms,
    Room {
        ticket: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        before: Option<i64>,
    },
    Disconnect,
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
    grant: Mutex<Option<Grant>>,
    busy: tokio::sync::Mutex<()>,
}

impl TaskLink {
    pub(super) fn new(host: Arc<dyn HostBridge>) -> Self {
        Self {
            host,
            grant: Mutex::default(),
            busy: tokio::sync::Mutex::new(()),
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
                let grant = Grant {
                    generation: Uuid::new_v4(),
                    id: id.into(),
                    name: clean(&peer.peer.display_name),
                    code,
                    control,
                    share_team: control && params["shareTeam"] == Value::Bool(true),
                    issued: Instant::now(),
                    expires: std::time::SystemTime::now() + LIFETIME,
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
        let (generation, share_team) = {
            let slot = util::lock(&self.grant);
            let Some(g) = slot.as_ref().filter(|g| g.accepts(&req)) else {
                return failure(403);
            };
            (g.generation, g.control && g.share_team)
        };
        let Ok(op) = serde_json::from_value::<Query>(req.body.unwrap_or_default()) else {
            return failure(400);
        };
        if matches!(op, Query::Disconnect) {
            let mut slot = util::lock(&self.grant);
            if slot.as_ref().is_some_and(|g| g.generation == generation) {
                *slot = None
            }
            return ok(json!({"ok":true}));
        }
        // Do not queue/retry writes. Revocation never waits for a callback.
        let Ok(_busy) = self.busy.try_lock() else {
            return failure(409);
        };
        let valid = |g: &Grant| g.generation == generation && g.remaining() > 0;
        match op {
            Query::Disconnect => unreachable!(),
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
            Query::List | Query::ListWithTeam => {
                let include_team = share_team && matches!(op, Query::ListWithTeam);
                let params = if include_team {
                    json!({"shareTeam":true})
                } else {
                    json!({})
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
                    });
                }
                ok(json!(Snapshot {
                    control: g.control,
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
                match self.host.request(HOST_COMMAND, command).await {
                    Ok(Value::Bool(true)) => ok(json!({"ok":true})),
                    Ok(_) => failure(409),
                    Err(_) => failure(503),
                }
            }
        }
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
    let denied = "请在电脑的在线群聊「发现」中核对安全码并授权这台手机。";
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
    let room_read = matches!(op, Query::Rooms | Query::Room { .. });
    let list = matches!(op, Query::List | Query::ListWithTeam);
    let offline = if room_read || list {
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
    let reply = channel
        .send(PeerRequest {
            method: "POST".into(),
            body: Some(json!(op)),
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
                        || !matches!(op, Query::ListWithTeam)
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

    struct ReviewHost;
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
        let service = authorized(Arc::new(ReviewHost));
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
