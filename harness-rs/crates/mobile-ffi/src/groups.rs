//! The phone is a member of the same encrypted groups as the desktop. It
//! connects out through the existing WorldBase relay. Only the embedded
//! authenticated WebSocket can call this adapter. No LAN discovery, project
//! server, arbitrary file paths, command execution, or peer trust overrides.

use async_trait::async_trait;
use serde_json::{json, Value};
use std::{
    net::Ipv4Addr,
    path::PathBuf,
    sync::{Arc, Weak},
    time::Duration,
};
use tokio::sync::{Mutex, OnceCell};
use worldbase_core::Hub;
use worldbase_lan::{
    channel::{Channel, PeerChannel, PeerLink, StartOptions},
    DiscoveryService,
};
use worldbase_online_groups::{HostBridge, NoHost, OnlineGroups, OpenOptions};
use worldbase_protocol::{
    event::{now_rfc3339, EventFrame, EventKind},
    rpc::{ErrorObject, SERVER_ERROR},
};

mod vault;

type Reply = Result<Value, ErrorObject>;

struct MobileHost(Weak<Hub>);

#[async_trait]
impl HostBridge for MobileHost {
    async fn request(&self, kind: &str, payload: Value) -> Result<Value, String> {
        // An Agent belongs to its host. Joining from a phone must not grant
        // peers access to the phone's own models, tools or credentials.
        NoHost.request(kind, payload).await
    }

    async fn notify(&self, event: &str, payload: Value) {
        if let Some(hub) = self.0.upgrade() {
            let _ = hub.event_tx.send(EventFrame {
                stream_id: "host:event".into(),
                seq: 0,
                ts: now_rfc3339(),
                kind: EventKind::HostEvent {
                    event: event.to_owned(),
                    payload,
                },
            });
        }
    }
}

pub(crate) struct MobileGroups {
    hub: Weak<Hub>,
    vault_lock: Mutex<()>,
    connect: worldbase_online_groups::connect::Connect,
    host: Arc<dyn HostBridge>,
    directory: PathBuf,
    discovery: Arc<DiscoveryService>,
    channel: Arc<Channel>,
    groups: OnceCell<OnlineGroups>,
    joining: Mutex<()>,
}

fn unavailable(reason: impl Into<String>) -> ErrorObject {
    ErrorObject::new(SERVER_ERROR, reason.into())
}

fn secure_link(value: &Value, scheme: &str) -> Result<String, ErrorObject> {
    let refused = || ErrorObject::invalid_params("请使用受信任的加密连接地址。");
    let link = value
        .as_str()
        .map(str::trim)
        .filter(|s| s.len() <= 2048)
        .ok_or_else(refused)?;
    let url = reqwest::Url::parse(link).map_err(|_| refused())?;
    if url.scheme() != scheme
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(refused());
    }
    Ok(link.to_owned())
}

impl MobileGroups {
    pub fn new(hub: &Arc<Hub>) -> Self {
        Self::with_store(
            Arc::downgrade(hub),
            hub.store.data_dir().join("online-groups"),
        )
    }

    fn with_store(host: Weak<Hub>, directory: PathBuf) -> Self {
        let discovery = Arc::new(DiscoveryService::new());
        let hub = host.clone();
        let host = Arc::new(MobileHost(host));
        Self {
            hub,
            vault_lock: Mutex::new(()),
            connect: worldbase_online_groups::connect::Connect::new(
                &directory,
                host.clone(),
                false,
            ),
            host,
            directory,
            channel: Arc::new(Channel::new(discovery.clone())),
            discovery,
            groups: OnceCell::new(),
            joining: Mutex::new(()),
        }
    }

    async fn open(&self) -> Result<&OnlineGroups, ErrorObject> {
        self.groups
            .get_or_try_init(|| async {
                let service = OnlineGroups::open(OpenOptions {
                    data_dir: self.directory.clone(),
                    host: self.host.clone(),
                })
                .map_err(|_| unavailable("无法读取本机的在线群聊。"))?;
                service.set_host_facts("WorldBase Mobile", env!("CARGO_PKG_VERSION"));
                service.attach_channel(self.channel.clone());
                self.update_announcement(&service)?;
                // The existing relay terminates the inner mutually authenticated
                // TLS tunnel here. Its destination is fixed and never advertised.
                let status = self
                    .channel
                    .start(StartOptions {
                        port: 0,
                        bind: Ipv4Addr::LOCALHOST.into(),
                        instance_id: service.instance_id().into(),
                        data_dir: self.directory.clone(),
                        handshake_timeout: None,
                        header_timeout: None,
                        request_timeout: None,
                        max_connections: None,
                    })
                    .await;
                if !status.listening {
                    return Err(unavailable("在线群聊暂时无法启动。"));
                }
                service.start();
                Ok(service)
            })
            .await
    }

    fn update_announcement(&self, service: &OnlineGroups) -> Result<(), ErrorObject> {
        // Update only the relay announcement. Never start the UDP listener
        // or publish the phone's network interfaces, even after a rename.
        let mut identity = service.discovery_identity();
        identity.base_url.clear();
        self.discovery
            .update(identity)
            .map_err(|_| unavailable("群聊身份更新失败。"))?;
        Ok(())
    }

    async fn channel_call(&self, method: &'static str, value: Value) -> Reply {
        self.channel
            .dispatch(method, value)
            .await
            .ok_or_else(|| ErrorObject::method_not_found(method))?
            // The request URL can contain an invitation code. Never include
            // a raw HTTP error or a relay credential in a JSON-RPC error.
            .map_err(|_| unavailable("连接失败，请检查服务器地址、邀请和网络。"))
    }

    async fn request(groups: &OnlineGroups, method: &str, args: Value) -> Reply {
        groups.dispatch(method, args).await.map_err(|error| {
            ErrorObject::with_data(SERVER_ERROR, error.message, json!({"code":error.code}))
        })
    }

    pub async fn call(&self, params: Value) -> Reply {
        let action = params["action"].as_str().unwrap_or_default();
        let args = params.get("args").cloned().unwrap_or_else(|| json!([]));
        if !args.is_array() {
            return Err(ErrorObject::invalid_params("群聊参数格式错误。"));
        }
        match action {
            "connect" => self.connect_call(args[0].clone()).await,
            "previewInvite" => {
                let link = secure_link(&args[0], "https")?;
                self.channel_call("lan.channel.previewInvite", json!({"link":link}))
                    .await
            }
            "joinInvite" => {
                let link = secure_link(&args[0], "https")?;
                let group_id = args[1]
                    .as_str()
                    .filter(|s| !s.is_empty() && s.len() <= 256)
                    .ok_or_else(|| ErrorObject::invalid_params("请先预览群聊邀请。"))?;
                let _joining = self.joining.lock().await;
                let groups = self.open().await?;
                let target = self
                    .channel
                    .redeem_invite(json!({"link":link, "groupId":group_id}), true)
                    .await
                    .map_err(|_| unavailable("无法加入，请检查邀请是否过期。"))?;
                let peer = target["peerId"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| unavailable("邀请缺少群聊服务器信息。"))?;
                // Wait for an authenticated peer announcement, then submit
                // exactly one join request. Approval can arrive asynchronously.
                let ready = async {
                    loop {
                        if self
                            .channel
                            .peers()
                            .iter()
                            .any(|p| p.peer.instance_id == peer && p.link == PeerLink::Secure)
                        {
                            break;
                        }
                        tokio::time::sleep(Duration::from_millis(250)).await;
                    }
                };
                tokio::time::timeout(Duration::from_secs(15), ready)
                    .await
                    .map_err(|_| {
                        unavailable("已连接中继，群聊服务器暂时离线。请稍后在可加入的群聊中重试。")
                    })?;
                Self::request(groups, "requestJoin", json!([peer, group_id])).await
            }
            "connectRelay" => {
                let url = secure_link(&args[0], "wss")?;
                let _joining = self.joining.lock().await;
                self.open().await?;
                self.channel_call(
                    "lan.channel.configureRelay",
                    json!({
                        "url":url, "token":args[1], "forceRelay":true
                    }),
                )
                .await
            }
            "disconnectRelay" => {
                let _joining = self.joining.lock().await;
                self.open().await?;
                self.channel_call(
                    "lan.channel.configureRelay",
                    json!({
                        "url":"", "token":"", "forceRelay":true
                    }),
                )
                .await
            }
            "taskDevices" => {
                self.open().await?;
                let mut status = worldbase_lan::channel::task_link::devices(self.channel.as_ref());
                let relay = self
                    .channel_call("lan.channel.relayStatus", json!({}))
                    .await?;
                status["connected"] = relay["connected"].clone();
                Ok(status)
            }
            "taskLink" => {
                self.open().await?;
                worldbase_lan::channel::task_link::request(self.channel.as_ref(), &args[0])
                    .await
                    .map_err(unavailable)
            }
            "relayStatus" => {
                self.open().await?;
                self.channel_call("lan.channel.relayStatus", json!({}))
                    .await
            }
            "state" => {
                let groups = self.open().await?;
                let mut state = Self::request(groups, "state", json!([])).await?;
                state["reactionEmoji"] = json!(worldbase_online_groups::REACTION_EMOJI);
                state["relay"] = self
                    .channel_call("lan.channel.relayStatus", json!({}))
                    .await?;
                // Accept/decline only needs the request id, never the token.
                if let Some(inbox) = state["inbox"].as_array_mut() {
                    for item in inbox.iter_mut().filter_map(Value::as_object_mut) {
                        item.remove("inviteToken");
                    }
                }
                Ok(state)
            }
            "saveIdentity" => {
                let name = args[0]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| ErrorObject::invalid_params("请输入群聊昵称。"))?;
                let groups = self.open().await?;
                Self::request(groups, action, json!([{"displayName":name}])).await?;
                self.update_announcement(groups)?;
                Ok(Value::Null)
            }
            "getGroup" | "sync" | "sendMessage" | "markMessagesRead" | "setViewedGroup"
            | "setMessageReaction" | "readAttachment" | "requestJoin" | "acceptInvitation"
            | "declineInvitation" | "decideJoinRequest" | "create" | "invite" => {
                let result = Self::request(self.open().await?, action, args).await?;
                // Some operations return a whole inbox. Let the caller
                // refresh the same redacted snapshot used on startup.
                if matches!(action, "declineInvitation" | "decideJoinRequest" | "invite") {
                    Ok(Value::Null)
                } else {
                    Ok(result)
                }
            }
            _ => Err(ErrorObject::method_not_found("mobile.groups")),
        }
    }
}

impl Drop for MobileGroups {
    fn drop(&mut self) {
        if let Some(service) = self.groups.get() {
            service.stop();
        }
    }
}

#[cfg(test)]
mod roundtrip;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn connections_require_an_encrypted_origin_without_embedded_secrets() {
        for link in [
            "file:///tmp/file",
            "http://example.org/invite/a",
            "https://user:password@example.org",
            "https://example.org?key=x",
        ] {
            assert!(secure_link(&json!(link), "https").is_err());
        }
        assert!(secure_link(&json!("https://example.org/invite/abc"), "https").is_ok());
        assert!(secure_link(&json!("wss://example.org"), "wss").is_ok());
    }
}
