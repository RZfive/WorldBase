//! The renderer and Dart never see a session credential or get a generic
//! authenticated HTTP proxy. Only the operations in this module issue HTTP.
use super::{browser::BrowserControl, invalid, now, offline, phone::PhonePolicy};
use crate::{GroupError, GroupResult};
use reqwest::{Client, Method};
use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    sync::{OnceLock, Weak},
    time::Duration,
};
use tokio::sync::Mutex;
use worldbase_lan::channel::{task_link::TaskAuthority, Channel, PeerChannel};

pub(super) struct Api {
    origin: String,
    http: Client,
    channel: OnceLock<Weak<Channel>>,
    credentials: Mutex<Option<(String, i64)>>,
    receipts: PathBuf,
    pub(super) phones: PhonePolicy,
    pub(super) browser: BrowserControl,
}

impl Api {
    pub fn new(
        origin: &str,
        path: &Path,
        host: Option<std::sync::Arc<dyn crate::HostBridge>>,
    ) -> GroupResult<Self> {
        let mut builder = Client::builder()
            .timeout(Duration::from_secs(12))
            .redirect(reqwest::redirect::Policy::none());
        // Workerd's development HTTP adapter can close a pooled HTTP/1.1
        // connection while the local simulator switches request context.
        // Keep normal HTTPS pooling for all deployed origins.
        if origin.starts_with("http://127.0.0.1:") {
            builder = builder.no_proxy().pool_max_idle_per_host(0);
        }
        let http = builder
            .build()
            .map_err(|_| GroupError::unavailable("无法初始化账号服务连接。"))?;
        let receipts = path.join("receipts");
        if let Ok(files) = std::fs::read_dir(&receipts) {
            for item in files.flatten() {
                if item
                    .file_name()
                    .to_str()
                    .is_some_and(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
                    && item
                        .metadata()
                        .and_then(|m| m.modified())
                        .ok()
                        .and_then(|t| t.elapsed().ok())
                        .is_some_and(|age| age.as_secs() > 86400)
                {
                    let _ = std::fs::remove_file(item.path());
                }
            }
        }
        Ok(Self {
            origin: origin.into(),
            http,
            credentials: Mutex::new(None),
            channel: OnceLock::new(),
            receipts,
            phones: PhonePolicy::new(path),
            browser: BrowserControl::new(host),
        })
    }
    pub fn attach(&self, ch: Weak<Channel>) {
        let _ = self.channel.set(ch);
    }
    async fn request(
        &self,
        method: Method,
        path: &str,
        body: Option<&Value>,
        token: Option<&str>,
    ) -> GroupResult<Value> {
        let mut req = self.http.request(method, format!("{}{path}", self.origin));
        if let Some(token) = token {
            req = req.bearer_auth(token);
        }
        if let Some(value) = body {
            req = req.json(value);
        }
        let mut res = req.send().await.map_err(|e| {
            if e.is_timeout() {
                GroupError::unavailable("账号服务请求超时，请刷新后核实结果。")
            } else if e.is_connect() {
                GroupError::unavailable("账号服务无法连接，请检查网络。")
            } else {
                GroupError::unavailable("账号请求中断，请检查操作是否已完成。")
            }
        })?;
        let status = res.status();
        // An account roster can contain several large groups. Keep the
        // narrower response bound on all other calls, including vault reads.
        let limit = if super::account_groups::directory_path(path) && status.is_success() {
            8 * 1024 * 1024
        } else {
            1024 * 1024
        };
        let mut data = Vec::new();
        while let Some(bytes) = res
            .chunk()
            .await
            .map_err(|_| GroupError::unavailable("账号响应传输中断。"))?
        {
            if data.len() + bytes.len() > limit {
                return Err(GroupError::unavailable("账号响应过大。"));
            }
            data.extend_from_slice(&bytes);
        }
        let answer: Value = serde_json::from_slice(&data).map_err(|_| {
            GroupError::unavailable(format!(
                "账号服务响应格式异常（HTTP {}）。",
                status.as_u16()
            ))
        })?;
        if !status.is_success() {
            let reason = answer["error"]
                .as_str()
                .filter(|text| text.len() < 256)
                .unwrap_or("请求未完成，请刷新重试。");
            return Err(GroupError::new(
                if status == 401 {
                    "signed-out"
                } else {
                    "connect-refused"
                },
                reason,
            ));
        }
        Ok(answer)
    }
    async fn exchange(&self, payload: &Value) -> GroupResult<Value> {
        let channel = self
            .channel
            .get()
            .and_then(Weak::upgrade)
            .ok_or_else(offline)?;
        let challenge = self
            .request(
                Method::POST,
                "/v1/bindings/challenge",
                Some(&json!({})),
                None,
            )
            .await?;
        let proof = channel
            .connect_proof(
                challenge["nonce"].as_str().ok_or_else(invalid)?,
                &payload.to_string(),
            )
            .map_err(|_| GroupError::unavailable("无法使用本机设备证书。"))?;
        self.request(Method::POST, "/v1/bindings/confirm", Some(&proof), None)
            .await
    }
    fn read_credentials(&self, v: &mut Value) -> GroupResult<(String, i64)> {
        let channel = self
            .channel
            .get()
            .and_then(Weak::upgrade)
            .ok_or_else(offline)?;
        if v["device"]["id"] != channel.identity().instance_id
            || v["device"]["accountId"] != v["account"]["id"]
            || !self.phones.account_matches(&v["account"]["id"])
        {
            return Err(invalid());
        }
        let token = v
            .get_mut("token")
            .ok_or_else(invalid)?
            .take()
            .as_str()
            .filter(|s| s.len() == 43)
            .ok_or_else(invalid)?
            .to_string();
        Ok((token, v["expiresAt"].as_i64().ok_or_else(invalid)?))
    }
    pub async fn enroll(&self, input: &Value) -> GroupResult<Value> {
        let mut answer = match self.exchange(input).await {
            Err(original)
                if original.code == crate::code::UNAVAILABLE
                    && matches!(
                        input["op"].as_str(),
                        Some("register" | "pair" | "resume" | "completeLogin" | "resumeLogin")
                    ) =>
            {
                // If confirmation completed but its HTTP response was lost,
                // ask for this certificate's current state. Never replay a
                // one-time code or create a second account.
                self.exchange(&json!({"op":"resume"}))
                    .await
                    .map_err(|_| original)?
            }
            other => other?,
        };
        if answer.get("token").is_some() {
            *self.credentials.lock().await = Some(self.read_credentials(&mut answer)?);
            // Whitelist the response: the HTTP protocol can grow private fields.
            return Ok(json!({"account":answer["account"],"device":answer["device"]}));
        }
        Ok(answer)
    }
    async fn session(&self) -> GroupResult<String> {
        let mut slot = self.credentials.lock().await;
        if let Some((token, until)) = &*slot {
            if *until > now() + 30 {
                return Ok(token.clone());
            }
        }
        let mut answer = self.exchange(&json!({"op":"resume"})).await?;
        let data = self.read_credentials(&mut answer)?;
        let value = data.0.clone();
        *slot = Some(data);
        Ok(value)
    }
    async fn call(&self, method: Method, path: &str, body: Option<&Value>) -> GroupResult<Value> {
        let token = self.session().await?;
        let value = self.request(method.clone(), path, body, Some(&token)).await;
        if value.as_ref().is_err_and(|e| e.code == "signed-out") {
            let mut slot = self.credentials.lock().await;
            if slot.as_ref().is_some_and(|(s, _)| s == &token) {
                *slot = None;
            }
            drop(slot);
            // Region changes may invalidate a session. Only reads may be repeated.
            if method == Method::GET {
                let refreshed = self.session().await?;
                return self.request(method, path, None, Some(&refreshed)).await;
            }
        }
        value
    }
    pub async fn get(&self, path: &str) -> GroupResult<Value> {
        self.call(Method::GET, path, None).await
    }
    pub async fn post(&self, path: &str, body: &Value) -> GroupResult<Value> {
        self.call(Method::POST, path, Some(body)).await
    }
    pub async fn save_profile(&self, body: &Value) -> GroupResult<Value> {
        let allowed = [
            "mode",
            "revision",
            "modelId",
            "allowedHostIds",
            "dailyTokens",
            "perRunTokens",
        ];
        // Validate before transmission too. In particular, neither a raw key
        // nor an arbitrary nested object can be hidden in a profile field.
        let hosts = body["allowedHostIds"]
            .as_array()
            .filter(|hosts| hosts.len() <= 50)
            .ok_or_else(invalid)?;
        let daily = body["dailyTokens"]
            .as_u64()
            .filter(|v| *v <= 100_000_000)
            .ok_or_else(invalid)?;
        let mode = body["mode"].as_str().ok_or_else(invalid)?;
        if !body
            .as_object()
            .is_some_and(|m| m.len() == allowed.len() && allowed.iter().all(|k| m.contains_key(*k)))
            || !matches!(mode, "local" | "byok" | "worldbase_cloud")
            || body["revision"].as_u64().is_none()
            || !body["perRunTokens"].as_u64().is_some_and(|v| v <= daily)
            || (mode == "local" && !body["modelId"].is_null())
            || (mode != "local" && !body["modelId"].is_string())
        {
            return Err(invalid());
        }
        if !hosts.is_empty() {
            let directory = self.get("/v1/me").await?;
            let devices = directory["devices"].as_array().ok_or_else(invalid)?;
            if !hosts.iter().all(|id| {
                id.is_string()
                    && devices.iter().any(|d| {
                        d["id"] == *id
                            && d["kind"] == "desktop"
                            && d["accountId"] == directory["account"]["id"]
                    })
            }) {
                return Err(GroupError::invalid("只能选择本账号绑定的电脑。"));
            }
        }
        if let Some(model) = body["modelId"].as_str() {
            let catalog = self.get("/v1/models").await?;
            if !catalog["models"]
                .as_array()
                .is_some_and(|m| m.iter().any(|item| item["id"] == model))
            {
                return Err(GroupError::invalid("请选择可用模型。"));
            }
        }
        self.call(Method::PUT, "/v1/model-profile", Some(body))
            .await
    }
    pub async fn delete(&self, path: &str) -> GroupResult<Value> {
        self.call(Method::DELETE, path, None).await
    }

    pub async fn logout(&self, id: &str) -> GroupResult<()> {
        let path = format!("/v1/bindings/{id}");
        match self.delete(&path).await {
            Ok(_) => Ok(()),
            Err(err) if err.code == "signed-out" => {
                // A route migration also invalidates old tokens. Verify with
                // the device certificate before treating it as a revocation.
                match self.session().await {
                    Err(e) if e.code == "signed-out" => Ok(()),
                    Err(e) => Err(e),
                    Ok(_) => self.delete(&path).await.map(|_| ()),
                }
            }
            Err(e) => Err(e),
        }
    }
}

#[async_trait::async_trait]
impl TaskAuthority for Api {
    async fn activate_trusted(&self, peer: &str, code: &str, version: &str) -> bool {
        let Some(channel) = self.channel.get().and_then(Weak::upgrade) else {
            return false;
        };
        self.phones
            .activate(self, &channel, peer, code, version)
            .await
    }

    async fn current(&self, peer: &str, version: &str) -> bool {
        self.get(&format!("/v1/grants/{peer}"))
            .await
            .is_ok_and(|g| {
                g["phone"] == peer
                    && g["version"] == version
                    && g["expiresAt"].as_i64().unwrap_or(0) > now()
                    && (g["trustVersion"].is_null()
                        || self
                            .channel
                            .get()
                            .and_then(Weak::upgrade)
                            .is_some_and(|ch| self.phones.permits(&ch, peer, &g)))
            })
    }
    async fn disconnect(&self, peer: &str, version: &str) {
        let _ = self
            .delete(&format!("/v1/grants/{peer}?version={version}"))
            .await;
    }
    async fn browser_request(&self, frame: Value) -> Option<String> {
        self.browser.receive(self, &frame).await
    }
    fn receipt_dir(&self) -> &Path {
        &self.receipts
    }
}
