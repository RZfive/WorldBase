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
    outgoing: Option<mpsc::Sender<Command>>,
}
enum Command {
    Open { target: String, tcp: TcpStream },
}

pub struct Relay {
    config: RelayConfig,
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
    ) -> Self {
        let state = Arc::new(Mutex::new(State {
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
                let result = session(
                    &options,
                    &identity,
                    &discovery,
                    port,
                    shared.clone(),
                    &updates,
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
                    s.outgoing = None;
                }
                tokio::time::sleep(Duration::from_secs(delay)).await;
                delay = (delay * 2).min(15);
            }
        });
        Self {
            config,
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
                let _ = tx.send(Command::Open { target, tcp }).await;
            }
        });
        Ok(Proxy { port, task })
    }
}
pub struct Proxy {
    pub port: u16,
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
    if let Ok(peer) = serde_json::from_value(value) {
        state.peers.insert(id, peer);
    }
    state.status.peer_count = state.peers.len();
}
struct Stream {
    input: mpsc::Sender<Vec<u8>>,
    opened: Option<oneshot::Sender<()>>,
    credit: Arc<Semaphore>,
}
async fn session(
    config: &RelayConfig,
    identity: &TlsIdentity,
    discovery: &DiscoveryService,
    port: u16,
    state: Arc<Mutex<State>>,
    updates: &tokio::sync::watch::Sender<u64>,
) -> Result<()> {
    let mut request = config.endpoint()?.into_client_request()?;
    request
        .headers_mut()
        .insert("Authorization", format!("Bearer {}", config.token).parse()?);
    let (mut ws, _) = tokio::time::timeout(
        Duration::from_secs(10),
        connect_async_with_config(
            request,
            Some(
                WebSocketConfig::default()
                    .max_message_size(Some(65_572))
                    .max_frame_size(Some(65_572)),
            ),
            true,
        ),
    )
    .await??;
    let challenge = tokio::time::timeout(Duration::from_secs(10), ws.next())
        .await?
        .ok_or_else(|| anyhow!("中继未返回认证挑战"))??;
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
    ws.send(Message::text(
        json!({"type":"auth", "version":3, "certificate":identity.certificate_pem(),
        "signature":base64::engine::general_purpose::STANDARD.encode(sig.as_ref()),
        "announcement":announcement(identity, discovery)})
        .to_string(),
    ))
    .await?;
    let ready = tokio::time::timeout(Duration::from_secs(10), ws.next())
        .await?
        .ok_or_else(|| anyhow!("中继拒绝设备认证"))??;
    let ready: Value = serde_json::from_str(ready.to_text()?)?;
    if ready["type"] != "ready" {
        bail!("中继拒绝设备认证");
    }
    let (commands_tx, mut commands) = mpsc::channel(16);
    {
        let mut s = util::lock(&state);
        s.peers.clear();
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
    let mut tick = tokio::time::interval(Duration::from_secs(5));
    let mut last_frame = tokio::time::Instant::now();
    loop {
        tokio::select! {
            _ = tick.tick() => {
                if last_frame.elapsed() > Duration::from_secs(45) { bail!("中继心跳超时"); }
                wire.send(Message::text(json!({"type":"announce","peer":announcement(identity, discovery)}).to_string())).await?;
                wire.send(Message::text("{\"type\":\"ping\"}")).await?;
            }
            job = jobs.join_next() => {
                if matches!(job, Some(Ok(Err(_))) | Some(Err(_))) { bail!("中继流连接失败"); }
            }
            command = commands.recv() => if let Some(Command::Open { target, tcp }) = command {
                if streams.len() >= 16 { continue; }
                let id = uuid::Uuid::new_v4().to_string();
                let (opened, ready) = oneshot::channel();
                let mut stream = spawn_bridge(&mut jobs, tcp, id.clone(), wire.clone(), Some(ready));
                stream.opened = Some(opened);
                streams.insert(id.clone(), stream);
                wire.send(Message::text(json!({"type":"open","target":target,"stream":id}).to_string())).await?;
            },
            frame = source.next() => {
                let frame = frame.ok_or_else(|| anyhow!("中继连接关闭"))??;
                last_frame = tokio::time::Instant::now();
                match frame {
                    Message::Text(text) => {
                        let value: Value = serde_json::from_str(&text)?;
                        let id = value["stream"].as_str().unwrap_or("").to_string();
                        match value["type"].as_str().unwrap_or("") {
                            "hosted_changed" => { updates.send_modify(|n| *n = n.wrapping_add(1)); },
                            "presence" => {
                                put_peer(&mut util::lock(&state), value["peer"].clone(), identity.instance_id());
                                if value["peer"]["capabilities"].as_array().is_some_and(|caps| caps.iter().any(|v| v == "hosted-groups-v1")) {
                                    updates.send_modify(|n| *n = n.wrapping_add(1));
                                }
                            },
                            "offline" => {
                                let mut s = util::lock(&state);
                                if let Some(id) = value["peerId"].as_str() { s.peers.remove(id); }
                                s.status.peer_count = s.peers.len();
                            }
                            "credit" => if let Some(stream) = streams.get(&id) {
                                if let Some(bytes) = value["bytes"].as_u64().filter(|n| *n > 0 && *n <= 65536) {
                                    let room = (256 * 1024usize).saturating_sub(stream.credit.available_permits());
                                    stream.credit.add_permits(room.min(bytes as usize));
                                }
                            },
                            "opened" => if let Some(stream) = streams.get_mut(&id) {
                                if let Some(opened) = stream.opened.take() { let _ = opened.send(()); }
                            },
                            "incoming" if id.len() == 36 && streams.len() < 16 => {
                                // Destination is fixed locally, never supplied by the relay (no TCP proxy/SSRF).
                                let tcp = TcpStream::connect((Ipv4Addr::LOCALHOST, port)).await?;
                                let stream = spawn_bridge(&mut jobs, tcp, id.clone(), wire.clone(), None);
                                streams.insert(id, stream);
                            }
                            "close" => { streams.remove(&id); }
                            _ => {}
                        }
                    }
                    Message::Binary(bytes) if bytes.len() >= 36 && bytes.len() <= 65_572 => {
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
) -> Stream {
    let (input, mut received) = mpsc::channel::<Vec<u8>>(8);
    let credit = Arc::new(Semaphore::new(256 * 1024));
    let available = credit.clone();
    jobs.spawn(async move {
        if let Some(ready) = ready {
            if !matches!(tokio::time::timeout(Duration::from_secs(10), ready).await, Ok(Ok(()))) { return Ok(()); }
        }
        let _ = tcp.set_nodelay(true);
        let mut buffer = vec![0u8; 32 * 1024];
        loop {
            let read_size = available.available_permits().min(buffer.len());
            tokio::select! {
                _ = available.acquire(), if available.available_permits() == 0 => {},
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
                        if wire.send(Message::text(json!({"type":"credit","stream":id,"bytes":bytes.len()}).to_string())).await.is_err() { break; }
                    },
                    None => break,
                }
            }
        }
        let _ = wire.send(Message::text(json!({"type":"close","stream":id}).to_string())).await;
        Ok(())
    });
    Stream {
        input,
        credit,
        opened: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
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
