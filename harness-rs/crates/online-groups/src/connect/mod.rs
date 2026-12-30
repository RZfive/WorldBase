//! Shared native WorldBase Connect client. One independent certificate,
//! loopback channel, group store and event namespace per cloud identity.
//! Legacy LAN and private relay files are never imported or rewritten.
mod account_groups;
mod api;
mod browser;
mod operations;
mod phone;
mod profiles;
mod vault;

use crate::{GroupError, GroupResult, HostBridge, OnlineGroups, OpenOptions, PeerChannel};
use api::Api;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    net::Ipv4Addr,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, OnceLock,
    },
};
use tokio::sync::{Mutex, RwLock};
use uuid::Uuid;
use worldbase_lan::{
    channel::{api::safety_code, Channel, StartOptions},
    DiscoveryService,
};

const PUBLIC_ORIGIN: &str = "https://connect.worldbase.world";
const MAX_PROFILES: usize = 12;
const LOGIN_MARKER: &str = "pending-login.json";

/// The web handoff URL is a one-time capability. Keep only its server-side
/// lookup digest on disk. It cannot open a browser session or finish enrollment
/// without the device certificate and a fresh signed challenge.
#[derive(serde::Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct PendingLogin {
    state_hash: String,
    expires_at: i64,
}
impl PendingLogin {
    fn from_state(state: &str, expires_at: i64) -> Self {
        Self {
            state_hash: format!("{:x}", Sha256::digest(state.as_bytes())),
            expires_at,
        }
    }
    fn read(directory: &Path) -> Option<Self> {
        let raw = std::fs::read(directory.join(LOGIN_MARKER)).ok()?;
        let marker = serde_json::from_slice::<Self>(&raw).ok()?;
        // The service remains authoritative for expiry. Retain an expired
        // attempt for explicit cancellation, including a lost final reply.
        (marker.expires_at > 0
            && marker.expires_at <= now() + 900
            && marker.state_hash.len() == 64
            && marker
                .state_hash
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)))
        .then_some(marker)
    }
    fn request(&self) -> Value {
        json!({"op":"resumeLogin","stateHash":self.state_hash})
    }
}
fn now() -> i64 {
    chrono::Utc::now().timestamp()
}
fn invalid() -> GroupError {
    GroupError::invalid("账号、设备或请求参数无效，请刷新后重试。")
}
fn offline() -> GroupError {
    GroupError::unavailable("暂时无法连接 WorldBase 账号服务，请检查网络。")
}
fn field<'a>(v: &'a Value, key: &str) -> GroupResult<&'a str> {
    v[key]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 256)
        .ok_or_else(invalid)
}
fn account_name<'a>(v: &'a Value, key: &str) -> GroupResult<&'a str> {
    static FORBIDDEN: OnceLock<regex::Regex> = OnceLock::new();
    let forbidden = FORBIDDEN.get_or_init(|| regex::Regex::new(r"[\p{Cc}\p{Cf}]").unwrap());
    let name = field(v, key)?;
    if name.encode_utf16().count() > 60 || forbidden.is_match(name) {
        return Err(invalid());
    }
    Ok(name)
}
fn id<'a>(v: &'a Value, key: &str) -> GroupResult<&'a str> {
    field(v, key)
        .ok()
        .filter(|s| worldbase_lan::channel::identity::is_valid_instance_id(s))
        .ok_or_else(invalid)
}

struct ProfileEvents {
    space: String,
    host: Arc<dyn HostBridge>,
}

#[async_trait::async_trait]
impl HostBridge for ProfileEvents {
    async fn request(&self, _kind: &str, _payload: Value) -> Result<Value, String> {
        // Joining a cloud group never grants access to local models or tools.
        Err("当前群未启用本机 Agent 操作".into())
    }
    async fn notify(&self, _event: &str, payload: Value) {
        self.host
            .notify(
                "connect.changed",
                json!({"spaceId":self.space,"groupId":payload["groupId"]}),
            )
            .await
    }
}

struct Space {
    key: String,
    directory: PathBuf,
    channel: Arc<Channel>,
    api: Arc<Api>,
    groups: OnlineGroups,
    binding: OnceLock<std::sync::Mutex<Value>>,
    closed: AtomicBool,
    access_lock: Mutex<()>,
    group_lock: Mutex<()>,
    pending: Mutex<Option<(Value, Value)>>,
    events: std::sync::Mutex<Option<tokio::task::JoinHandle<()>>>,
}

impl Space {
    async fn open(hub: &Connect, key: &str) -> GroupResult<Arc<Self>> {
        if Uuid::parse_str(key).is_err() {
            return Err(invalid());
        }
        let directory = hub.root.join(key);
        std::fs::create_dir_all(&directory).map_err(GroupError::io)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&directory, std::fs::Permissions::from_mode(0o700))
                .map_err(GroupError::io)?;
        }
        let api = Arc::new(Api::new(
            &hub.origin,
            &directory,
            hub.desktop.then(|| hub.host.clone()),
        )?);
        let mut transport = Channel::new(Arc::new(DiscoveryService::new())).for_connect();
        if hub.desktop {
            transport = transport.with_account_tasks(hub.host.clone(), api.clone());
        }
        let channel = Arc::new(transport);
        api.attach(Arc::downgrade(&channel));
        let groups = OnlineGroups::open(OpenOptions {
            data_dir: directory.clone(),
            host: Arc::new(ProfileEvents {
                space: key.into(),
                host: hub.host.clone(),
            }),
        })?;
        groups.shared.with_state(|s| s.awaiting_directory = true);
        groups.set_host_facts(
            if hub.desktop {
                "WorldBase Desktop"
            } else {
                "WorldBase Mobile"
            },
            env!("CARGO_PKG_VERSION"),
        );
        let status = channel
            .start(StartOptions {
                port: 0,
                bind: Ipv4Addr::LOCALHOST.into(),
                instance_id: groups.instance_id().into(),
                data_dir: directory.clone(),
                handshake_timeout: None,
                header_timeout: None,
                request_timeout: None,
                max_connections: None,
            })
            .await;
        if !status.listening {
            return Err(GroupError::unavailable("设备加密通道无法启动。"));
        }
        groups.attach_channel(channel.clone());
        Ok(Arc::new(Self {
            key: key.into(),
            directory,
            channel,
            api,
            groups,
            binding: OnceLock::new(),
            closed: AtomicBool::new(false),
            access_lock: Mutex::new(()),
            group_lock: Mutex::new(()),
            pending: Mutex::new(None),
            events: std::sync::Mutex::new(None),
        }))
    }
    fn binding(&self) -> GroupResult<std::sync::MutexGuard<'_, Value>> {
        let binding = self
            .binding
            .get()
            .ok_or_else(invalid)?
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if self.closed.load(Ordering::Acquire) {
            return Err(invalid());
        }
        Ok(binding)
    }
    fn local(&self) -> GroupResult<Value> {
        let binding = self.binding()?;
        Ok(json!({"spaceId":self.key,"account":binding["account"],"device":binding["device"]}))
    }
    // Both a rename and a directory refresh hold group_lock across the HTTP
    // request and this update. Only the display name is mutable on a binding.
    fn remember_account_name(&self, account: &Value) -> GroupResult<()> {
        let mut binding = self.binding()?;
        if binding["account"]["id"] != account["id"] {
            return Err(invalid());
        }
        if binding["account"]["name"] != account["name"] {
            binding["account"]["name"] = json!(account_name(account, "name")?);
            // A read-only local cache must not make the caller retry a
            // successful mutation.
            if crate::store::write_json_atomic(&self.directory.join("binding.json"), &*binding)
                .is_err()
            {
                tracing::warn!("Could not persist the updated Connect display name");
            }
        }
        Ok(())
    }
    async fn activate(
        self: &Arc<Self>,
        hub: &Connect,
        binding: Value,
        persist: bool,
    ) -> GroupResult<Value> {
        if binding["device"]["id"] != self.groups.instance_id()
            || binding["device"]["accountId"] != binding["account"]["id"]
            || binding["device"]["safetyCode"] != safety_code(&self.channel.identity().fingerprint)
        {
            return Err(GroupError::forbidden("设备证书已变化，请重新绑定。"));
        }
        self.api.phones.bind(id(&binding["account"], "id")?)?;
        if persist {
            self.groups
                .dispatch(
                    "saveIdentity",
                    json!([{"displayName":binding["device"]["name"],
                "advertiseGroups":false,"discoveryEnabled":false}]),
                )
                .await?;
            crate::store::write_json_atomic(&self.directory.join("binding.json"), &binding)
                .map_err(GroupError::io)?;
            let _ = std::fs::remove_file(self.directory.join("pending-pair.json"));
            let _ = std::fs::remove_file(self.directory.join(LOGIN_MARKER));
        }
        self.binding
            .set(std::sync::Mutex::new(binding))
            .map_err(|_| invalid())?;
        let relay = hub.origin.replacen("http", "ws", 1);
        self.channel
            .connect_account(&relay)
            .await
            .map_err(|_| GroupError::unavailable("账号已确认，设备连接启动失败。"))?;
        if let Some(mut updates) = self.channel.update_receiver() {
            let host = hub.host.clone();
            let id = self.key.clone();
            let weak = Arc::downgrade(self);
            let watcher = tokio::spawn(async move {
                loop {
                    if let Some(space) = weak.upgrade() {
                        space.restore_changed_groups().await;
                    } else {
                        break;
                    }
                    if updates.changed().await.is_err() {
                        break;
                    }
                    host.notify("connect.changed", json!({"spaceId":id,"directory":true}))
                        .await;
                }
            });
            *self.events.lock().unwrap_or_else(|e| e.into_inner()) = Some(watcher);
        }
        self.groups.start();
        self.local()
    }
    fn release(&self) {
        self.closed.store(true, Ordering::Release);
        self.api.browser.revoke(None);
        if let Some(task) = self.events.lock().unwrap_or_else(|e| e.into_inner()).take() {
            task.abort();
        }
        self.groups.stop();
        self.channel.detach_handler();
    }
    async fn stop(&self) {
        self.release();
        self.channel.stop().await;
    }
}
impl Drop for Space {
    fn drop(&mut self) {
        self.release();
    }
}

/// Hosts use one manager. A renderer cannot change its origin, data root or
/// whether this is a desktop capable of granting access.
pub struct Connect {
    desktop: bool,
    root: PathBuf,
    origin: String,
    host: Arc<dyn HostBridge>,
    spaces: RwLock<BTreeMap<String, Arc<Space>>>,
    initialized: Mutex<Option<profiles::Lease>>,
    lifecycle: Mutex<()>,
}

impl Connect {
    pub fn new(root: &Path, host: Arc<dyn HostBridge>, desktop: bool) -> Self {
        let origin = PUBLIC_ORIGIN;
        #[cfg(debug_assertions)]
        let origin = option_env!("WORLDBASE_CONNECT_ORIGIN").unwrap_or(origin);
        #[cfg(debug_assertions)]
        let debug = std::env::var("WORLDBASE_CONNECT_ORIGIN").ok();
        #[cfg(debug_assertions)]
        let origin = debug.as_deref().unwrap_or(origin);
        Self::at(root, host, desktop, origin)
    }
    fn at(root: &Path, host: Arc<dyn HostBridge>, desktop: bool, origin: &str) -> Self {
        let parsed = reqwest::Url::parse(origin).ok().filter(|u| {
            (u.scheme() == "https"
                || (cfg!(debug_assertions)
                    && u.scheme() == "http"
                    && u.host_str() == Some("127.0.0.1")))
                && u.username().is_empty()
                && u.password().is_none()
                && u.query().is_none()
                && u.fragment().is_none()
                && u.path() == "/"
        });
        let origin = parsed
            .map(|u| u.origin().ascii_serialization())
            .unwrap_or_else(|| PUBLIC_ORIGIN.into());
        let directory = hex_prefix(&origin);
        Self {
            desktop,
            root: root.join("connect").join(directory),
            origin,
            host,
            spaces: RwLock::new(BTreeMap::new()),
            initialized: Mutex::new(None),
            lifecycle: Mutex::new(()),
        }
    }

    /// Reopen known profiles locally. Never block startup on a remote request.
    pub async fn restore(&self) -> GroupResult<()> {
        self.initialize(false).await
    }

    async fn initialize(&self, enrolling: bool) -> GroupResult<()> {
        let mut initialized = self.initialized.lock().await;
        if initialized.is_some() {
            return Ok(());
        }
        // An idle desktop with no login must not prevent a CLI sign-in.
        if self.desktop && !enrolling && self.saved_profiles()?.is_empty() {
            return Ok(());
        }
        let lease = profiles::Lease::acquire(self)?;
        if self.root.exists() {
            let profiles = self.saved_profiles()?;
            let entries = profiles.entries;
            let pending = profiles.pending;
            for (key, binding) in entries.into_iter().take(MAX_PROFILES) {
                if let Ok(space) = Space::open(self, &key).await {
                    if space.activate(self, binding, false).await.is_ok() {
                        self.spaces.write().await.insert(key, space);
                    } else {
                        space.stop().await;
                    }
                }
            }
            if let Some((key, expiry, request)) = pending {
                if let Ok(space) = Space::open(self, &key).await {
                    let mut status = json!({"spaceId":key,"pending":true,"expiresAt":expiry,
                        "safetyCode":safety_code(&space.channel.identity().fingerprint)});
                    if request["op"] == "resumeLogin" {
                        status["browserLogin"] = json!(true);
                    }
                    *space.pending.lock().await = Some((request, status));
                    self.spaces.write().await.insert(key, space);
                }
            }
        }
        *initialized = Some(lease);
        Ok(())
    }

    async fn release_if_empty(&self) {
        let mut init = self.initialized.lock().await;
        if self.desktop && self.spaces.read().await.is_empty() {
            *init = None;
        }
    }

    pub async fn shutdown(&self) {
        let _guard = self.lifecycle.lock().await;
        let mut init = self.initialized.lock().await;
        let entries = std::mem::take(&mut *self.spaces.write().await);
        for space in entries.into_values() {
            space.stop().await
        }
        *init = None;
    }
    async fn lookup(&self, key: &str) -> GroupResult<Arc<Space>> {
        self.spaces
            .read()
            .await
            .get(key)
            .cloned()
            .ok_or_else(invalid)
    }
    /// A one-shot client must wait for the initial authenticated roster
    /// before its first group command. Never retry a write to infer readiness.
    pub async fn wait_for_roster(&self, key: &str) -> GroupResult<()> {
        let space = self.lookup(key).await?;
        space.local()?;
        tokio::time::timeout(std::time::Duration::from_secs(10), async {
            while space.channel.account_memberships().is_none() {
                tokio::time::sleep(std::time::Duration::from_millis(80)).await;
            }
        })
        .await
        .map_err(|_| GroupError::unavailable("账号通道连接超时，未发送操作。"))
    }

    async fn start(&self, input: &Value) -> GroupResult<Value> {
        let _guard = self.lifecycle.lock().await;
        self.initialize(true).await?;
        let result = self.enroll(input).await;
        self.release_if_empty().await;
        result
    }

    async fn enroll(&self, input: &Value) -> GroupResult<Value> {
        // One pending attempt is sufficient for a device. A second attempt
        // never replaces an already signed-in profile.
        let previous: Vec<_> = self
            .spaces
            .read()
            .await
            .values()
            .filter(|s| s.binding.get().is_none())
            .cloned()
            .collect();
        for item in previous {
            self.cancel_pending(&item).await?;
        }
        let count = self.spaces.read().await.len();
        if count >= MAX_PROFILES || (self.desktop && count > 0) {
            return Err(GroupError::invalid("已达到此客户端的账号数量上限。"));
        }
        let name = field(input, "name")?;
        let kind = if self.desktop { "desktop" } else { "mobile" };
        let mut payload = json!({"name":name,"kind":kind,"region":field(input,"region")?});
        match input["op"].as_str() {
            Some("register") => payload["accountName"] = json!(field(input, "accountName")?),
            Some("pair") => payload["code"] = json!(field(input, "code")?),
            Some("login") => {}
            _ => return Err(invalid()),
        }
        payload["op"] = input["op"].clone();
        let key = Uuid::new_v4().to_string();
        let space = Space::open(self, &key).await?;
        self.spaces.write().await.insert(key, space.clone());
        match self.advance(&space, payload).await {
            Ok(answer) => Ok(answer),
            Err(e) => {
                self.forget(&space).await?;
                Err(e)
            }
        }
    }
    async fn advance(&self, space: &Arc<Space>, mut payload: Value) -> GroupResult<Value> {
        let answer = space.api.enroll(&payload).await?;
        if answer.get("account").is_some() {
            let account = &answer["account"]["id"];
            let duplicate = self
                .spaces
                .read()
                .await
                .values()
                .find(|s| s.binding().is_ok_and(|b| &b["account"]["id"] == account))
                .cloned();
            if let Some(existing) = duplicate {
                // A second successful sign-in must not rotate the original
                // certificate or lose its grants. If revocation is interrupted,
                // retain the signed recovery path so it can be retried.
                if let Some((request, _)) = space.pending.lock().await.as_mut() {
                    *request = json!({"op":"resume"});
                }
                space.api.logout(space.groups.instance_id()).await?;
                self.forget(space).await?;
                let _guard = existing.group_lock.lock().await;
                match existing.api.get("/v1/me").await {
                    Ok(data) if &data["account"]["id"] == account => {
                        existing.remember_account_name(&data["account"])?;
                        let mut current = existing.local()?;
                        current["existing"] = json!(true);
                        return Ok(current);
                    }
                    Err(err) if err.code != "signed-out" => return Err(err),
                    _ => {
                        return Err(GroupError::invalid(
                            "该账号在本机的授权已失效，请先从本机移除旧账号，再重新连接。",
                        ))
                    }
                }
            }
            *space.pending.lock().await = None;
            return space.activate(self, answer, true).await;
        }
        if let Some(state) = answer.get("state") {
            payload["op"] = json!("completeLogin");
            payload["state"] = state.clone();
        } else if payload["op"] == "pair" {
            payload = json!({"op":"resume"});
        }
        let mut pending = space.pending.lock().await;
        let mut status = json!({"spaceId":space.key,"pending":true,"expiresAt":answer["expiresAt"],
            "safetyCode":safety_code(&space.channel.identity().fingerprint)});
        if let Some(url) = answer["loginUrl"].as_str() {
            if !(self.origin.starts_with("https://")
                || (cfg!(debug_assertions) && self.origin.starts_with("http://127.0.0.1:")))
                || state_url(&self.origin, &answer).as_deref() != Some(url)
            {
                return Err(invalid());
            }
            let marker = PendingLogin::from_state(
                answer["state"].as_str().ok_or_else(invalid)?,
                answer["expiresAt"].as_i64().ok_or_else(invalid)?,
            );
            crate::store::write_json_atomic(&space.directory.join(LOGIN_MARKER), &marker)
                .map_err(GroupError::io)?;
            status["loginUrl"] = json!(url);
        } else if let Some((_, old)) = pending.as_ref() {
            if status["expiresAt"].is_null() {
                status["expiresAt"] = old["expiresAt"].clone();
            }
            if let Some(url) = old.get("loginUrl") {
                status["loginUrl"] = url.clone();
            }
        }
        if matches!(
            payload["op"].as_str(),
            Some("completeLogin" | "resumeLogin")
        ) {
            status["browserLogin"] = json!(true);
        }
        if payload["op"] == "resume" {
            let expiry = status["expiresAt"].as_i64().ok_or_else(invalid)?;
            crate::store::write_json_atomic(&space.directory.join("pending-pair.json"), &expiry)
                .map_err(GroupError::io)?;
        }
        *pending = Some((payload, status.clone()));
        Ok(status)
    }
    async fn cancel_pending(&self, space: &Space) -> GroupResult<()> {
        if space.binding.get().is_some() {
            return Err(invalid());
        }
        // Never erase the private key of an approved device just because
        // the user closed the pairing screen before seeing the last reply.
        if space.pending.lock().await.is_some() {
            space.api.enroll(&json!({"op":"cancel"})).await?;
        }
        self.forget(space).await
    }
    async fn forget(&self, space: &Space) -> GroupResult<()> {
        self.spaces.write().await.remove(&space.key);
        space.stop().await;
        // Only files under this generated profile, never the existing LAN store.
        if space.directory.parent() != Some(&self.root) || Uuid::parse_str(&space.key).is_err() {
            return Err(invalid());
        }
        std::fs::remove_dir_all(&space.directory).map_err(GroupError::io)
    }
    pub async fn call(&self, input: Value) -> GroupResult<Value> {
        self.restore().await?;
        let op = field(&input, "op")?;
        match op {
            "accounts" => {
                let spaces = self.spaces.read().await;
                let entries = spaces
                    .values()
                    .filter_map(|s| s.local().ok())
                    .collect::<Vec<_>>();
                let pending =
                    if let Some(space) = spaces.values().find(|s| s.binding.get().is_none()) {
                        space
                            .pending
                            .lock()
                            .await
                            .as_ref()
                            .map(|(_, status)| status.clone())
                    } else {
                        None
                    };
                return Ok(
                    json!({"accounts":entries,"pending":pending,"desktop":self.desktop,"origin":self.origin}),
                );
            }
            "register" | "pair" | "login" => return self.start(&input).await,
            _ => {}
        }
        let key = id(&input, "spaceId")?;
        let space = self.lookup(key).await?;
        if matches!(op, "finish" | "cancel" | "logout") {
            let _guard = self.lifecycle.lock().await;
            if space.closed.load(Ordering::Acquire) {
                return Err(invalid());
            }
            if op == "finish" {
                let (payload, _) = space.pending.lock().await.clone().ok_or_else(invalid)?;
                return self.advance(&space, payload).await;
            }
            if op == "cancel" {
                self.cancel_pending(&space).await?;
                self.release_if_empty().await;
                return Ok(json!({"ok":true}));
            }
            space.local()?;
            let remote = if input["localOnly"] == true {
                false
            } else {
                space.api.logout(space.groups.instance_id()).await?;
                true
            };
            self.forget(&space).await?;
            self.release_if_empty().await;
            return Ok(json!({"ok":true,"revoked":remote}));
        }
        space.local()?;
        let result = space.action(self, op, &input).await?;
        if space.closed.load(Ordering::Acquire) {
            return Err(invalid());
        }
        Ok(result)
    }
}
fn state_url(origin: &str, answer: &Value) -> Option<String> {
    let state = answer["state"].as_str()?;
    (state.len() == 43
        && state
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-'))
    .then(|| format!("{origin}/oauth/authorize?state={state}"))
}

fn hex_prefix(origin: &str) -> String {
    format!("{:x}", Sha256::digest(origin.as_bytes()))[..24].to_owned()
}

#[cfg(test)]
mod tests;
