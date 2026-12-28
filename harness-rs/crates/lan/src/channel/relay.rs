//! Public relay transport. Carries the original TLS connection, never group JSON.
//! The loopback adapters are private to this process and never saved as peer addresses.
use super::{identity::TlsIdentity, util};
use crate::{DiscoveredPeer, DiscoveryService};
use anyhow::{anyhow, bail, Context, Result};
use base64::Engine;
use futures_util::{SinkExt, StreamExt};
use ring::{
    rand::SystemRandom,
    signature::{EcdsaKeyPair, ECDSA_P256_SHA256_ASN1_SIGNING},
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    net::Ipv4Addr,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    sync::{mpsc, oneshot, Semaphore},
    task::{JoinHandle, JoinSet},
};
use tokio_tungstenite::{
    connect_async_with_config,
    tungstenite::{client::IntoClientRequest, protocol::WebSocketConfig, Message},
};

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RelayConfig {
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub token: String,
    #[serde(default)]
    pub force_relay: bool,
}
impl RelayConfig {
    pub fn validate(&self) -> Result<()> {
        if self.url.is_empty() {
            return Ok(());
        }
        let u = reqwest::Url::parse(&self.url).context("无效的中继地址")?;
        if !matches!(u.scheme(), "ws" | "wss")
            || u.host_str().is_none()
            || !u.username().is_empty()
            || u.password().is_some()
            || u.query().is_some()
            || u.fragment().is_some()
            || !matches!(u.path(), "" | "/" | "/v1/channel")
        {
            bail!("中继地址需为 ws:// 或 wss://，不能包含用户名、密码、查询参数或其他路径。");
        }
        if self.token.len() < 24 || !self.token.bytes().all(|b| (0x21..=0x7e).contains(&b)) {
            bail!("中继接入凭证至少需要 24 个可打印字符。");
        }
        Ok(())
    }
    fn endpoint(&self) -> Result<String> {
        let mut u = reqwest::Url::parse(&self.url)?;
        u.set_path("/v1/channel");
        Ok(u.to_string())
    }
}

#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RelayStatus {
    pub url: String,
    pub configured: bool,
    pub connected: bool,
    pub force_relay: bool,
    pub peer_count: usize,
    pub error: Option<String>,
}
#[derive(Default)]
struct State {
    status: RelayStatus,
    peers: HashMap<String, DiscoveredPeer>,
    allowed_groups: HashMap<String, Vec<String>>,
    memberships: Option<HashMap<String, Vec<String>>>,
    outgoing: Option<mpsc::Sender<Command>>,
    browser: Option<Arc<dyn super::task_link::TaskAuthority>>,
    task_proxy: Option<(String, String, Arc<Proxy>)>,
    group_proxies: HashMap<String, Arc<Proxy>>,
}
enum Command {
    Open {
        target: String,
        tcp: TcpStream,
        task: bool,
    },
    ReleaseTask,
}

pub struct Relay {
    config: RelayConfig,
    pub(super) official: bool,
    pub(super) sends: Semaphore,
    state: Arc<Mutex<State>>,
    task: JoinHandle<()>,
}
impl Drop for Relay {
    fn drop(&mut self) {
        self.task.abort();
    }
}
impl Relay {
    pub fn start(
        config: RelayConfig,
        identity: Arc<TlsIdentity>,
        discovery: Arc<DiscoveryService>,
        port: u16,
        updates: tokio::sync::watch::Sender<u64>,
        official: bool,
        browser: Option<Arc<dyn super::task_link::TaskAuthority>>,
    ) -> Self {
        let state = Arc::new(Mutex::new(State {
            browser,
            status: RelayStatus {
                url: config.url.clone(),
                configured: !config.url.is_empty(),
                force_relay: config.force_relay,
                ..Default::default()
            },
            ..Default::default()
        }));
        let shared = state.clone();
        let options = config.clone();
        let task = tokio::spawn(async move {
            if options.url.is_empty() {
                return;
            }
            let mut delay = 1;
            loop {
                let began = tokio::time::Instant::now();
                let result = session(
                    &options,
                    &identity,
                    &discovery,
                    port,
                    shared.clone(),
                    &updates,
                    official,
                )
                .await;
                {
                    let mut s = util::lock(&shared);
                    s.status.connected = false;
                    s.status.peer_count = 0;
                    s.status.error = Some(
                        result
                            .err()
                            .map_or_else(|| "中继连接已断开".into(), |e| e.to_string()),
                    );
                    s.peers.clear();
                    s.allowed_groups.clear();
                    s.memberships = None;
                    s.task_proxy = None;
                    s.group_proxies.clear();
                    s.outgoing = None;
                }
                updates.send_modify(|n| *n = n.wrapping_add(1));
                if began.elapsed() > Duration::from_secs(30) {
                    delay = 1;
                }
                let jitter = uuid::Uuid::new_v4().as_u128() as u64 % (delay * 500);
                tokio::time::sleep(Duration::from_millis(delay * 1000 + jitter)).await;
                delay = (delay * 2).min(30);
            }
        });
        Self {
            config,
            official,
            sends: Semaphore::new(6),
            state,
            task,
        }
    }
    pub fn status(&self) -> RelayStatus {
        util::lock(&self.state).status.clone()
    }
    pub fn peers(&self) -> Vec<DiscoveredPeer> {
        util::lock(&self.state).peers.values().cloned().collect()
    }
    pub fn hosts(&self, peer_id: &str) -> bool {
        util::lock(&self.state)
            .peers
            .get(peer_id)
            .is_some_and(|p| p.capabilities.iter().any(|c| c == "hosted-groups-v1"))
    }
    pub fn force(&self) -> bool {
        self.config.force_relay
    }
    pub fn config(&self) -> &RelayConfig {
        &self.config
    }
    pub fn allows_group(&self, peer: &str, group: &str) -> bool {
        let s = util::lock(&self.state);
        s.memberships
            .as_ref()
            .and_then(|groups| groups.get(group))
            .is_some_and(|peers| peers.iter().any(|p| p == peer))
            && s.allowed_groups
                .get(peer)
                .is_some_and(|groups| groups.iter().any(|g| g == group))
    }
    pub fn memberships(&self) -> Option<HashMap<String, Vec<String>>> {
        let s = util::lock(&self.state);
        if !s.status.connected {
            return None;
        }
        s.memberships.clone()
    }
    pub(super) fn current_task_proxy(&self, proxy: &Arc<Proxy>) -> bool {
        util::lock(&self.state)
            .task_proxy
            .as_ref()
            .is_some_and(|(_, _, active)| Arc::ptr_eq(active, proxy))
    }
    pub fn release_task(&self, peer: &str, version: Option<&str>) {
        let mut s = util::lock(&self.state);
        // A disposed page or a late response from an older grant cannot
        // tear down the connection selected by a subsequent page.
        if !s
            .task_proxy
            .as_ref()
            .is_some_and(|(target, lease, _)| target == peer && version.is_none_or(|v| v == lease))
        {
            return;
        }
        s.task_proxy = None;
        if let Some(tx) = &s.outgoing {
            let _ = tx.try_send(Command::ReleaseTask);
        }
    }
    /// Reuse a bounded set of peer-specific loopback ports. PeerClient
    /// reuses authenticated connections within a 4-second idle window.
    /// Switching the selected task host never interrupts group traffic.
    pub async fn account_proxy(
        &self,
        target: &str,
        version: Option<&str>,
    ) -> Result<(Arc<Proxy>, bool)> {
        let for_tasks = version.is_some();
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let mut s = util::lock(&self.state);
        if !s.peers.contains_key(target) {
            bail!("设备已离线");
        }
        if let Some(version) = version {
            if let Some((peer, lease, proxy)) = &s.task_proxy {
                if peer == target && version == lease {
                    return Ok((proxy.clone(), true));
                }
            }
        } else if let Some(proxy) = s.group_proxies.get(target) {
            return Ok((proxy.clone(), true));
        }
        let tx = s.outgoing.clone().ok_or_else(|| anyhow!("中继尚未连接"))?;
        if for_tasks && s.task_proxy.is_some() {
            let _ = tx.try_send(Command::ReleaseTask);
        }
        let pooled = for_tasks || s.group_proxies.len() < 8;
        let port = listener.local_addr()?.port();
        let peer = target.to_owned();
        let task = tokio::spawn(async move {
            while let Ok((tcp, _)) = listener.accept().await {
                if tx
                    .send(Command::Open {
                        target: peer.clone(),
                        tcp,
                        task: for_tasks,
                    })
                    .await
                    .is_err()
                    || !pooled
                {
                    break;
                }
            }
        });
        let proxy = Arc::new(Proxy {
            port,
            task,
            serial: tokio::sync::Mutex::new(()),
        });
        if let Some(version) = version {
            s.task_proxy = Some((target.to_owned(), version.to_owned(), proxy.clone()));
        } else if pooled {
            s.group_proxies.insert(target.to_owned(), proxy.clone());
        }
        Ok((proxy, pooled))
    }
    /// One private loopback adapter per request. TLS and HTTP remain in PeerClient.
    pub async fn proxy(&self, target: &str) -> Result<Proxy> {
        let tx = {
            let s = util::lock(&self.state);
            if !s.peers.contains_key(target) {
                bail!("对方尚未连接中继服务器");
            }
            s.outgoing.clone().ok_or_else(|| anyhow!("中继尚未连接"))?
        };
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let port = listener.local_addr()?.port();
        let target = target.to_string();
        let task = tokio::spawn(async move {
            if let Ok(Ok((tcp, _))) =
                tokio::time::timeout(Duration::from_secs(10), listener.accept()).await
            {
                let _ = tx
                    .send(Command::Open {
                        target,
                        tcp,
                        task: false,
                    })
                    .await;
            }
        });
        Ok(Proxy {
            port,
            task,
            serial: tokio::sync::Mutex::new(()),
        })
    }
}
pub struct Proxy {
    pub port: u16,
    pub(super) serial: tokio::sync::Mutex<()>,
    task: JoinHandle<()>,
}
impl Drop for Proxy {
    fn drop(&mut self) {
        self.task.abort();
    }
}

fn announcement(identity: &TlsIdentity, discovery: &DiscoveryService) -> Value {
    let mut value = discovery
        .status()
        .local
        .and_then(|p| serde_json::to_value(p).ok())
        .unwrap_or_else(|| json!({}));
    if value["displayName"].as_str().unwrap_or("").is_empty() {
        value["displayName"] = json!(identity.instance_id());
    }
    value["instanceId"] = json!(identity.instance_id());
    value["certificate"] = json!(identity.certificate_pem());
    // Group protocol validates LAN hints. This is a hint only, not a public endpoint.
    if value["baseUrl"].as_str().unwrap_or("").is_empty() {
        value["baseUrl"] = json!("https://127.0.0.1:19529");
    }
    value
}
fn put_peer(state: &mut State, mut value: Value, me: &str) {
    let Some(id) = value["instanceId"].as_str().map(str::to_string) else {
        return;
    };
    if id == me || state.peers.len() >= 2000 {
        return;
    }
    // These are only announcements. PeerClient still authenticates the inner TLS peer.
    value["address"] = json!("relay");
    value["online"] = json!(true);
    value["lastSeenAt"] = json!(chrono::Utc::now().to_rfc3339());
    value["link"] = Value::Null;
    let groups = value["allowedGroups"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .take(if state.memberships.is_some() { 512 } else { 30 })
        .map(String::from)
        .collect();
    if let Ok(peer) = serde_json::from_value(value) {
        state.allowed_groups.insert(id.clone(), groups);
        state.peers.insert(id, peer);
    }
    state.status.peer_count = state.peers.len();
}
struct Stream {
    task: bool,
    input: mpsc::Sender<Vec<u8>>,
    opened: Option<oneshot::Sender<()>>,
    credit: Arc<Semaphore>,
}
const CREDIT_WINDOW: usize = 256 * 1024;
const CREDIT_BATCH: usize = 64 * 1024;

// The Connect sender begins with a full window. Grant one quarter back
// once it has actually drained to TCP, instead of sending an extra RPC
// for each tiny TLS record. A frame is at most one batch, so the pending
// remainder always fits in one batch. Preserve legacy per-frame credits.
fn drained_credit(pending: &mut usize, bytes: usize, official: bool) -> Option<usize> {
    if !official {
        return (bytes > 0).then_some(bytes);
    }
    *pending += bytes;
    if *pending < CREDIT_BATCH {
        return None;
    }
    *pending -= CREDIT_BATCH;
    Some(CREDIT_BATCH)
}

pub(super) fn proof(identity: &TlsIdentity, nonce: &str, payload: &str) -> Result<Value> {
    let rng = SystemRandom::new();
    let key = EcdsaKeyPair::from_pkcs8(
        &ECDSA_P256_SHA256_ASN1_SIGNING,
        identity.private_key_der(),
        &rng,
    )
    .map_err(|_| anyhow!("设备证书不可用"))?;
    let message = format!("worldbase-connect-v1\n{nonce}\n{payload}");
    let sig = key
        .sign(&rng, message.as_bytes())
        .map_err(|_| anyhow!("设备证明失败"))?;
    Ok(
        json!({"nonce":nonce,"payload":payload,"certificate":identity.certificate_pem(),
        "signature":base64::engine::general_purpose::STANDARD.encode(sig.as_ref())}),
    )
}

const FRAME_BYTES: usize = 65_572;
const ACCOUNT_ROSTER_BYTES: usize = 5 * 1024 * 1024;

// The transport must allow a large roster as a single WebSocket message.
// Keep data, proxy commands, challenges and self-hosted traffic under the
// original cap. Only authenticated account snapshots have a larger budget.
fn check_frame_size(official: bool, kind: &str, size: usize) -> Result<()> {
    if size > FRAME_BYTES
        && (!official || !matches!(kind, "ready" | "roster") || size > ACCOUNT_ROSTER_BYTES)
    {
        bail!("连接消息过大");
    }
    Ok(())
}

async fn session(
    config: &RelayConfig,
    identity: &TlsIdentity,
    discovery: &DiscoveryService,
    port: u16,
    state: Arc<Mutex<State>>,
    updates: &tokio::sync::watch::Sender<u64>,
    official: bool,
) -> Result<()> {
    let mut request = config.endpoint()?.into_client_request()?;
    let frame_limit = if official {
        request
            .headers_mut()
            .insert("X-WorldBase-Group-Roster", "2".parse()?);
        ACCOUNT_ROSTER_BYTES
    } else {
        FRAME_BYTES
    };
    request
        .headers_mut()
        .insert("Authorization", format!("Bearer {}", config.token).parse()?);
    let (mut ws, _) = tokio::time::timeout(
        Duration::from_secs(10),
        connect_async_with_config(
            request,
            Some(
                WebSocketConfig::default()
                    .max_message_size(Some(frame_limit))
                    .max_frame_size(Some(frame_limit)),
            ),
            true,
        ),
    )
    .await??;
    let challenge = tokio::time::timeout(Duration::from_secs(10), ws.next())
        .await?
        .ok_or_else(|| anyhow!("中继未返回认证挑战"))??;
    check_frame_size(official, "challenge", challenge.len())?;
    let challenge: Value = serde_json::from_str(challenge.to_text()?)?;
    if challenge["version"] != 3 {
        bail!("客户端与服务器传输版本不一致，请更新到兼容版本。");
    }
    let nonce = challenge["nonce"]
        .as_str()
        .filter(|n| n.len() <= 128)
        .ok_or_else(|| anyhow!("中继认证挑战无效"))?;
    let rng = SystemRandom::new();
    let key = EcdsaKeyPair::from_pkcs8(
        &ECDSA_P256_SHA256_ASN1_SIGNING,
        identity.private_key_der(),
        &rng,
    )
    .map_err(|_| anyhow!("无法使用现有设备身份"))?;
    let sig = key
        .sign(&rng, format!("worldbase-relay-v1\n{nonce}").as_bytes())
        .map_err(|_| anyhow!("设备签名失败"))?;
    let mut last_announcement = if official {
        json!({"instanceId":identity.instance_id()})
    } else {
        announcement(identity, discovery)
    };
    ws.send(Message::text(
        json!({"type":"auth", "version":3, "certificate":identity.certificate_pem(),
        "signature":base64::engine::general_purpose::STANDARD.encode(sig.as_ref()),
        "announcement":last_announcement})
        .to_string(),
    ))
    .await?;
    let ready = tokio::time::timeout(Duration::from_secs(10), ws.next())
        .await?
        .ok_or_else(|| anyhow!("中继拒绝设备认证"))??;
    check_frame_size(
        official,
        if ready.is_text() { "ready" } else { "binary" },
        ready.len(),
    )?;
    let ready: Value = serde_json::from_str(ready.to_text()?)?;
    if ready["type"] != "ready" {
        bail!("中继拒绝设备认证");
    }
    let idle = ready["features"]
        .as_array()
        .is_some_and(|v| v.iter().any(|k| k == "idle-v1"));
    if official && (!idle || !ready["memberships"].is_object()) {
        bail!("账号中继版本过旧");
    }
    let (commands_tx, mut commands) = mpsc::channel(16);
    {
        let mut s = util::lock(&state);
        s.peers.clear();
        if official {
            s.memberships = Some(serde_json::from_value(ready["memberships"].clone())?);
        }
        for peer in ready["peers"].as_array().into_iter().flatten() {
            put_peer(&mut s, peer.clone(), identity.instance_id());
        }
        s.status.connected = true;
        s.status.error = None;
        s.outgoing = Some(commands_tx);
    }
    updates.send_modify(|n| *n = n.wrapping_add(1));
    let (mut sink, mut source) = ws.split();
    let (wire, mut frames) = mpsc::channel::<Message>(32);
    let mut jobs = JoinSet::new();
    jobs.spawn(async move {
        while let Some(frame) = frames.recv().await {
            tokio::time::timeout(Duration::from_secs(15), sink.send(frame)).await??;
        }
        Ok::<(), anyhow::Error>(())
    });
    let mut streams: HashMap<String, Stream> = HashMap::new();
    // Account relay budgets outgoing and incoming traffic independently.
    let browser_limit = Arc::new(Semaphore::new(1));
    let stream_limit = if official { 32 } else { 16 };
    let mut tick = tokio::time::interval(Duration::from_secs(if idle { 25 } else { 5 }));
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut last_announced = tokio::time::Instant::now();
    let mut last_frame = tokio::time::Instant::now();
    loop {
        tokio::select! {
            _ = tick.tick() => {
                if last_frame.elapsed() > Duration::from_secs(if idle {80} else {45}) { bail!("中继心跳超时"); }
                if !official {
                    let next=announcement(identity,discovery);
                    if next!=last_announcement || (!idle && last_announced.elapsed()>=Duration::from_secs(30)) {
                        wire.send(Message::text(json!({"type":"announce","peer":next}).to_string())).await?;
                        last_announcement=next;
                        last_announced=tokio::time::Instant::now();
                    }
                }
                if idle { wire.send(Message::Ping(Default::default())).await?; }
                else { wire.send(Message::text("{\"type\":\"ping\"}")).await?; }
            }
            job = jobs.join_next() => {
                if matches!(job, Some(Ok(Err(_))) | Some(Err(_))) { bail!("中继流连接失败"); }
            }
            command = commands.recv() => if let Some(Command::Open { target, tcp, task }) = command {
                if streams.len() >= stream_limit { continue; }
                let id = uuid::Uuid::new_v4().to_string();
                let (opened, ready) = oneshot::channel();
                let mut stream = spawn_bridge(&mut jobs, tcp, id.clone(), wire.clone(), Some(ready), official);
                stream.opened = Some(opened);
                stream.task=task;
                streams.insert(id.clone(), stream);
                wire.send(Message::text(json!({"type":"open","target":target,"stream":id}).to_string())).await?;
            } else if matches!(command,Some(Command::ReleaseTask)) {
                let ids=streams.iter().filter(|(_,s)|s.task).map(|(id,_)|id.clone()).collect::<Vec<_>>();
                for id in ids {
                    streams.remove(&id);
                    wire.send(Message::text(json!({"type":"close","stream":id}).to_string())).await?;
                }
            },
            frame = source.next() => {
                let frame = frame.ok_or_else(|| anyhow!("中继连接关闭"))??;
                last_frame = tokio::time::Instant::now();
                match frame {
                    Message::Text(text) => {
                        let value: Value = serde_json::from_str(&text)?;
                        check_frame_size(official, if value["type"] == "roster" { "roster" } else { "command" }, text.len())?;
                        let id = value["stream"].as_str().unwrap_or("").to_string();
                        match value["type"].as_str().unwrap_or("") {
                            "roster" if official => {
                                let mut s=util::lock(&state);
                                s.memberships=Some(serde_json::from_value(value["memberships"].clone())?);
                                s.peers.clear(); s.allowed_groups.clear(); s.status.peer_count=0;
                                for peer in value["peers"].as_array().into_iter().flatten() {
                                    put_peer(&mut s,peer.clone(),identity.instance_id());
                                }
                                let State {group_proxies,task_proxy,peers,..}=&mut *s;
                                group_proxies.retain(|id,_|peers.contains_key(id));
                                if task_proxy.as_ref().is_some_and(|(id,_,_)|!peers.contains_key(id)) {
                                    *task_proxy=None;
                                }
                                updates.send_modify(|n| *n=n.wrapping_add(1));
                            }
                            "web_request" if official && text.len() <= 13000 => {
                                let Some(authority) = util::lock(&state).browser.clone() else {continue};
                                let Some(nonce) = value["nonce"].as_str().and_then(|v| uuid::Uuid::parse_str(v).ok()) else {continue};
                                let Ok(permit) = browser_limit.clone().try_acquire_owned() else {continue};
                                let sender = wire.clone();
                                jobs.spawn(async move {
                                    let _permit = permit;
                                    let packet = authority.browser_request(value).await;
                                    let frame = json!({"type":"web_reply","nonce":nonce,"packet":packet});
                                    sender.send(Message::text(frame.to_string())).await?;
                                    Ok(())
                                });
                            }
                            "directory_changed" if official => { updates.send_modify(|n| *n = n.wrapping_add(1)); },
                            "hosted_changed" => { updates.send_modify(|n| *n = n.wrapping_add(1)); },
                            "presence" => {
                                put_peer(&mut util::lock(&state), value["peer"].clone(), identity.instance_id());
                                if official || value["peer"]["capabilities"].as_array().is_some_and(|caps| caps.iter().any(|v| v == "hosted-groups-v1")) {
                                    updates.send_modify(|n| *n = n.wrapping_add(1));
                                }
                            },
                            "offline" => {
                                let mut s = util::lock(&state);
                                if let Some(id) = value["peerId"].as_str() { s.peers.remove(id); s.allowed_groups.remove(id); s.group_proxies.remove(id);
                                    if s.task_proxy.as_ref().is_some_and(|(peer,_,_)| peer==id) { s.task_proxy=None; }
                                }
                                s.status.peer_count = s.peers.len();
                                if official { updates.send_modify(|n| *n=n.wrapping_add(1)); }
                            }
                            "credit" => if let Some(stream) = streams.get(&id) {
                                if let Some(bytes) = value["bytes"].as_u64().filter(|n| *n > 0 && *n <= 65536) {
                                    let room = CREDIT_WINDOW.saturating_sub(stream.credit.available_permits());
                                    stream.credit.add_permits(room.min(bytes as usize));
                                }
                            },
                            "opened" => if let Some(stream) = streams.get_mut(&id) {
                                if let Some(opened) = stream.opened.take() { let _ = opened.send(()); }
                            },
                            "incoming" if id.len() == 36 && streams.len() < stream_limit => {
                                // Destination is fixed locally, never supplied by the relay (no TCP proxy/SSRF).
                                let tcp = TcpStream::connect((Ipv4Addr::LOCALHOST, port)).await?;
                                let stream = spawn_bridge(&mut jobs, tcp, id.clone(), wire.clone(), None, official);
                                streams.insert(id, stream);
                            }
                            "incoming" if id.len()==36=>{
                                wire.send(Message::text(json!({"type":"close","stream":id}).to_string())).await?;
                            }
                            "close" => { streams.remove(&id); }
                            _ => {}
                        }
                    }
                    Message::Binary(bytes) if bytes.len() > FRAME_BYTES => bail!("连接数据过大"),
                    Message::Binary(bytes) if bytes.len() >= 36 => {
                        let id = std::str::from_utf8(&bytes[..36])?;
                        if let Some(stream) = streams.get(id) {
                            if !matches!(tokio::time::timeout(Duration::from_secs(5), stream.input.send(bytes[36..].to_vec())).await, Ok(Ok(()))) {
                                streams.remove(id);
                                wire.send(Message::text(json!({"type":"close","stream":id}).to_string())).await?;
                            }
                        }
                    }
                    Message::Ping(bytes) => { wire.send(Message::Pong(bytes)).await?; }
                    Message::Close(_) => bail!("中继连接关闭"),
                    _ => {}
                }
            }
        }
        while let Some(Some(id)) = take_finished_stream(&mut streams) {
            wire.send(Message::text(
                json!({"type":"close","stream":id}).to_string(),
            ))
            .await?;
        }
    }
}
// A bridge drops its input receiver on EOF/error. Release that stream promptly.
fn take_finished_stream(streams: &mut HashMap<String, Stream>) -> Option<Option<String>> {
    let id = streams
        .iter()
        .find(|(_, s)| s.input.is_closed())
        .map(|(id, _)| id.clone())?;
    streams.remove(&id);
    Some(Some(id))
}
fn spawn_bridge(
    jobs: &mut JoinSet<Result<()>>,
    mut tcp: TcpStream,
    id: String,
    wire: mpsc::Sender<Message>,
    ready: Option<oneshot::Receiver<()>>,
    official: bool,
) -> Stream {
    let (input, mut received) = mpsc::channel::<Vec<u8>>(8);
    let credit = Arc::new(Semaphore::new(CREDIT_WINDOW));
    let available = credit.clone();
    jobs.spawn(async move {
        if let Some(ready) = ready {
            if !matches!(tokio::time::timeout(Duration::from_secs(10), ready).await, Ok(Ok(()))) { return Ok(()); }
        }
        let _ = tcp.set_nodelay(true);
        let mut buffer = vec![0u8; 32 * 1024];
        let mut drained = 0;
        loop {
            let read_size = available.available_permits().min(buffer.len());
            tokio::select! {
                // Use the same snapshot for both guards, or a credit arriving
                // between them could leave both of the read branches disabled.
                _ = available.acquire(), if read_size == 0 => {},
                read = tcp.read(&mut buffer[..read_size]), if read_size > 0 => {
                    let Ok(n) = read else { break; };
                    if n == 0 { break; }
                    if let Ok(permit) = available.try_acquire_many(n as u32) { permit.forget(); } else { break; }
                    let mut bytes = Vec::with_capacity(36 + n);
                    bytes.extend_from_slice(id.as_bytes()); bytes.extend_from_slice(&buffer[..n]);
                    if wire.send(Message::Binary(bytes.into())).await.is_err() { break; }
                }
                bytes = received.recv() => match bytes {
                    Some(bytes) => {
                        if tokio::time::timeout(Duration::from_secs(30), tcp.write_all(&bytes)).await.map_or(true, |r| r.is_err()) { break; }
                        if let Some(n) = drained_credit(&mut drained, bytes.len(), official) {
                            if wire.send(Message::text(json!({"type":"credit","stream":id,"bytes":n}).to_string())).await.is_err() { break; }
                        }
                    },
                    None => break,
                }
            }
        }
        // Dropping the receiver wakes the join set. take_finished_stream
        // sends one close only if the other end hasn't already closed.
        Ok(())
    });
    Stream {
        task: false,
        input,
        credit,
        opened: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn expanded_limit_is_only_for_official_account_rosters() {
        for kind in ["ready", "roster"] {
            assert!(check_frame_size(true, kind, ACCOUNT_ROSTER_BYTES).is_ok());
            assert!(check_frame_size(true, kind, ACCOUNT_ROSTER_BYTES + 1).is_err());
            assert!(check_frame_size(false, kind, FRAME_BYTES + 1).is_err());
        }
        for kind in ["command", "binary", "challenge"] {
            assert!(check_frame_size(true, kind, FRAME_BYTES + 1).is_err());
            assert!(check_frame_size(true, kind, FRAME_BYTES).is_ok());
        }
    }

    #[test]
    fn credits_cover_drained_bytes_without_acknowledging_every_small_record() {
        let (mut pending, mut acked, mut sent) = (0, 0, 0);
        for bytes in [1, 24, 4096, 65536, 32768, 5, 799, 251]
            .into_iter()
            .cycle()
            .take(1000)
        {
            sent += bytes;
            if let Some(n) = drained_credit(&mut pending, bytes, true) {
                assert_eq!(n, CREDIT_BATCH);
                acked += n;
            }
            assert_eq!(sent, pending + acked);
            assert!(pending < CREDIT_BATCH && pending < CREDIT_WINDOW);
        }
        assert!(sent > CREDIT_WINDOW * 10);
        assert_eq!(drained_credit(&mut 0, 98, false), Some(98));
    }
    #[tokio::test]
    async fn stale_task_page_cannot_close_the_new_host_or_grant() {
        let (outgoing, mut commands) = mpsc::channel(2);
        let proxy = Arc::new(Proxy {
            port: 0,
            task: tokio::spawn(async {}),
            serial: tokio::sync::Mutex::new(()),
        });
        let relay = Relay {
            config: RelayConfig::default(),
            official: true,
            sends: Semaphore::new(1),
            state: Arc::new(Mutex::new(State {
                task_proxy: Some(("second".into(), "new".into(), proxy.clone())),
                outgoing: Some(outgoing),
                ..State::default()
            })),
            task: tokio::spawn(async {}),
        };
        relay.release_task("first", Some("old"));
        relay.release_task("second", Some("old"));
        relay.release_task("first", None);
        assert!(commands.try_recv().is_err());
        assert!(relay.current_task_proxy(&proxy));
        relay.release_task("second", Some("new"));
        assert!(matches!(commands.try_recv(), Ok(Command::ReleaseTask)));
        assert!(!relay.current_task_proxy(&proxy));
    }

    #[test]
    fn relay_urls_do_not_relax_lan_addresses() {
        for url in [
            "https://example.com",
            "ws://user:secret@example.com",
            "ws://example.com/?token=x",
            "ws://example.com/wrong",
        ] {
            assert!(RelayConfig {
                url: url.into(),
                token: "x".repeat(32),
                force_relay: false
            }
            .validate()
            .is_err());
        }
        assert!(RelayConfig {
            url: "ws://49.233.216.70:28880".into(),
            token: "x".repeat(32),
            force_relay: false
        }
        .validate()
        .is_ok());
        assert!(super::super::address::assert_lan_url("https://49.233.216.70:28880").is_err());
    }
}
