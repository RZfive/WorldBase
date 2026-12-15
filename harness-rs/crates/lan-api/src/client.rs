//! Narrow, outbound-only client of the existing desktop project routes.
//! One connection belongs to one authenticated UI socket. Its credentials
//! never enter a project, the model context, the event log, or a response.

use std::{
    collections::BTreeSet,
    sync::{Arc, Mutex},
    time::Duration,
};

use reqwest::{redirect::Policy, Client, StatusCode, Url};
use serde::Serialize;
use serde_json::{json, Value};

use crate::{limit, LAN_AUTH_QUERY_PARAM};

#[derive(Debug, Serialize)]
pub struct ClientFailure {
    pub message: &'static str,
    pub disconnected: bool,
}
impl ClientFailure {
    fn problem(message: &'static str) -> Self {
        Self {
            message,
            disconnected: false,
        }
    }
    fn offline(message: &'static str) -> Self {
        Self {
            message,
            disconnected: true,
        }
    }
}

type Result<T> = std::result::Result<T, ClientFailure>;

fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && !id.starts_with('.')
        && id
            .chars()
            .all(|ch| ch.is_alphanumeric() || matches!(ch, '_' | '-' | '.'))
}

fn readable(path: &str) -> bool {
    !path.is_empty()
        && path.len() <= 1024
        && !path.chars().any(|c| c.is_control() || c == '\\')
        && path
            .split('/')
            .all(|part| !part.is_empty() && !part.starts_with('.'))
        && path.rsplit_once('.').is_some_and(|(_, extension)| {
            ["md", "markdown", "txt"]
                .iter()
                .any(|ext| extension.eq_ignore_ascii_case(ext))
        })
}

const BAD_RESULT: &str = "桌面端返回的内容无法识别。";
const CLOSED: &str = "当前连接已结束，请重新连接电脑。";

struct Access {
    session: String,
    origin: Url,
    project: String,
    token: String,
    http: Client,
    projects: Mutex<BTreeSet<String>>,
    closed: tokio::sync::watch::Sender<bool>,
}

impl Access {
    fn new(link: &str, token: &str) -> Result<Self> {
        let bad_url = || ClientFailure::problem("请填写有效的桌面项目地址。");
        let link = link.trim();
        if link.len() > 4096 || link.contains('\\') || link.chars().any(char::is_control) {
            return Err(bad_url());
        }
        let mut url = Url::parse(link).map_err(|_| bad_url())?;
        if url.host().is_none()
            || !url.username().is_empty()
            || url.password().is_some()
            || url.fragment().is_some()
            || url.port() == Some(0)
        {
            return Err(bad_url());
        }
        let local = matches!(url.host_str(), Some("127.0.0.1" | "[::1]"));
        if url.scheme() != "https" && !(local && url.scheme() == "http") {
            return Err(ClientFailure::problem(
                "请使用受信任的 HTTPS 桌面项目地址。",
            ));
        }
        let path = url.path().strip_prefix("/tool/").unwrap_or("");
        let path = path.strip_suffix('/').unwrap_or(path);
        let project = crate::qs::decode_uri_component(path).ok_or_else(bad_url)?;
        if !valid_id(&project) {
            return Err(ClientFailure::problem("项目链接应以 /tool/项目ID 结尾。"));
        }
        let token = if token.trim().is_empty() {
            url.query_pairs()
                .find(|(key, _)| key == LAN_AUTH_QUERY_PARAM)
                .map(|(_, value)| value.into_owned())
                .unwrap_or_default()
        } else {
            token.trim().to_owned()
        };
        if token.is_empty() || token.len() > 512 || !token.bytes().all(|b| b.is_ascii_graphic()) {
            return Err(ClientFailure::problem("请填写桌面端的访问令牌。"));
        }
        url.set_query(None);
        url.set_path("/");
        let http = Client::builder()
            .connect_timeout(Duration::from_secs(8))
            .redirect(Policy::none())
            .retry(reqwest::retry::never())
            .build()
            .map_err(|_| ClientFailure::offline("无法启动桌面连接。"))?;
        Ok(Self {
            session: uuid::Uuid::new_v4().to_string(),
            origin: url,
            token,
            http,
            projects: Mutex::new(BTreeSet::from([project.clone()])),
            project,
            closed: tokio::sync::watch::channel(false).0,
        })
    }

    async fn request(&self, segments: &[&str], post: Option<Value>) -> Result<Value> {
        let write = post.is_some();
        let unreachable = || {
            ClientFailure::offline(if write {
                "未收到回执，请在电脑上核对执行结果。"
            } else {
                "无法连接电脑，请检查地址和网络。"
            })
        };
        let mut url = self.origin.clone();
        url.path_segments_mut()
            .map_err(|_| unreachable())?
            .clear()
            .push("api")
            .extend(segments);
        let request = if let Some(body) = post {
            self.http.post(url).json(&body)
        } else {
            self.http.get(url)
        };
        let mut reply = request
            .bearer_auth(&self.token)
            .timeout(Duration::from_secs(if write { 120 } else { 15 }))
            .send()
            .await
            .map_err(|_| unreachable())?;
        match reply.status() {
            StatusCode::OK => {}
            StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => {
                return Err(ClientFailure::offline("授权无效或已过期，请重新连接。"))
            }
            _ => {
                return Err(ClientFailure::problem(
                    "电脑未能处理请求，请核对项目和权限。",
                ))
            }
        }
        let mut body = Vec::new();
        while let Some(chunk) = reply.chunk().await.map_err(|_| unreachable())? {
            if body.len() + chunk.len() > limit::TEXT_BODY {
                return Err(ClientFailure::problem("内容超过 2 MB，请在电脑上查看。"));
            }
            body.extend_from_slice(&chunk);
        }
        let reply: Value =
            serde_json::from_slice(&body).map_err(|_| ClientFailure::problem(BAD_RESULT))?;
        if !reply.is_object() {
            return Err(ClientFailure::problem(BAD_RESULT));
        }
        Ok(reply)
    }

    fn status(meta: &Value, id: &str) -> Result<Value> {
        let runtime = &meta["runtime"];
        if runtime["projectId"] != id
            || !runtime["status"].is_string()
            || !runtime["running"].is_boolean()
        {
            return Err(ClientFailure::offline(
                "无法验证项目，请核对桌面版本和地址。",
            ));
        }
        let name = meta["name"]
            .as_str()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(id);
        Ok(json!({"id":id,"name":name,"status":runtime["status"],"running":runtime["running"]}))
    }

    async fn run(&self, action: &str, args: &Value) -> Result<Value> {
        let id = args
            .get("projectId")
            .and_then(Value::as_str)
            .unwrap_or(&self.project);
        if !self.projects.lock().unwrap().contains(id) {
            return Err(ClientFailure::problem(
                "请先从这台电脑的项目列表中选择项目。",
            ));
        }
        match action {
            "sync" => Self::status(&self.request(&["projects", id], None).await?, id),
            "projects" => {
                let list = self.request(&["projects"], None).await?;
                let rows = list["projects"]
                    .as_array()
                    .ok_or_else(|| ClientFailure::problem(BAD_RESULT))?;
                let mut ids = BTreeSet::new();
                let mut result = Vec::new();
                for meta in rows {
                    if let Some(id) = meta["id"].as_str().filter(|id| valid_id(id)) {
                        if let Ok(status) = Self::status(meta, id) {
                            if ids.insert(id.to_string()) {
                                result.push(status);
                            }
                        }
                    }
                }
                ids.insert(self.project.clone());
                *self.projects.lock().unwrap() = ids;
                Ok(json!({"projects":result}))
            }
            "start" | "stop" => {
                self.request(&["projects", id, action], Some(json!({})))
                    .await?;
                Ok(json!({"ok":true}))
            }
            "logs" => {
                let data = self.request(&["projects", id, "logs"], None).await?;
                let entries = data["logs"]
                    .as_array()
                    .ok_or_else(|| ClientFailure::problem(BAD_RESULT))?;
                let mut lines = Vec::new();
                for entry in entries.iter().skip(entries.len().saturating_sub(100)) {
                    if let Some(line) = entry.as_str().or_else(|| entry["text"].as_str()) {
                        lines.push(line.replace(&self.token, "••••"));
                    }
                }
                Ok(json!({"content":lines.join("\n")}))
            }
            "documents" => {
                let tree = self.request(&["projects", id, "files"], None).await?;
                let files = tree["files"]
                    .as_array()
                    .ok_or_else(|| ClientFailure::problem(BAD_RESULT))?;
                let mut pending: Vec<_> = files.iter().collect();
                let mut paths = BTreeSet::new();
                while let Some(entry) = pending.pop() {
                    match entry["type"].as_str() {
                        Some("directory") => {
                            pending.extend(entry["children"].as_array().into_iter().flatten())
                        }
                        Some("file") => {
                            if let Some(path) = entry["path"].as_str().filter(|p| readable(p)) {
                                paths.insert(path);
                            }
                        }
                        _ => {}
                    }
                }
                Ok(json!({"paths":paths}))
            }
            "read" => {
                let path = args["path"]
                    .as_str()
                    .filter(|p| readable(p))
                    .ok_or_else(|| {
                        ClientFailure::problem("请选择项目内的 Markdown 或文本文件。")
                    })?;
                let mut route = vec!["projects", id, "files"];
                route.extend(path.split('/'));
                let data = self.request(&route, None).await?;
                let text = data["content"]
                    .as_str()
                    .ok_or_else(|| ClientFailure::problem(BAD_RESULT))?;
                Ok(json!({"content":text}))
            }
            "send" => {
                let input = args["messages"]
                    .as_array()
                    .filter(|messages| !messages.is_empty())
                    .ok_or_else(|| ClientFailure::problem("请填写消息。"))?;
                let mut messages = Vec::with_capacity(input.len());
                for turn in input {
                    if !matches!(turn["role"].as_str(), Some("user" | "assistant"))
                        || !turn["content"].is_string()
                    {
                        return Err(ClientFailure::problem("消息格式无效。"));
                    }
                    messages.push(json!({"role":turn["role"],"content":turn["content"]}));
                }
                let reply = self
                    .request(&["ai", "chat"], Some(json!({"messages":messages})))
                    .await?;
                let content = &reply["content"];
                let text = if let Some(text) = content.as_str() {
                    text.to_owned()
                } else {
                    content
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter(|part| part["type"] == "text")
                        .filter_map(|part| part["text"].as_str())
                        .collect::<Vec<_>>()
                        .join("\n")
                };
                if text.trim().is_empty() {
                    return Err(ClientFailure::problem(
                        "没有收到可显示的回复，请在电脑上核对结果。",
                    ));
                }
                Ok(json!({"content":text}))
            }
            _ => Err(ClientFailure::problem("不支持的桌面操作。")),
        }
    }
}

/// Non-persistent desktop session. The caller owns the authenticated
/// transport. Dropping that transport invalidates its project handle.
#[derive(Default)]
pub struct DesktopSession {
    active: Mutex<Option<Arc<Access>>>,
}

impl DesktopSession {
    pub async fn dispatch(&self, params: Value) -> Result<Value> {
        let action = params["action"].as_str().unwrap_or_default();
        if action == "open" {
            let access = Arc::new(Access::new(
                params["link"].as_str().unwrap_or(""),
                params["credential"].as_str().unwrap_or(""),
            )?);
            let result = json!({"session":access.session,"host":access.origin.host_str(),"projectId":access.project});
            if let Some(old) = self.active.lock().unwrap().replace(access) {
                old.closed.send_replace(true);
            }
            return Ok(result);
        }
        let access = {
            let mut active = self.active.lock().unwrap();
            let entry = active
                .as_ref()
                .filter(|entry| params["session"] == entry.session)
                .ok_or_else(|| ClientFailure::offline(CLOSED))?;
            if action == "close" {
                entry.closed.send_replace(true);
                *active = None;
                return Ok(json!({"ok":true}));
            }
            entry.clone()
        };
        let mut closed = access.closed.subscribe();
        tokio::select! {
            biased;
            _=closed.wait_for(|closed|*closed)=>Err(ClientFailure::offline(CLOSED)),
            result=access.run(action,&params)=>result,
        }
    }

    pub fn disconnect(&self) {
        if let Some(access) = self.active.lock().unwrap().take() {
            access.closed.send_replace(true);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn desktop_link_protects_token_and_project() {
        for invalid in [
            "http://192.168.1.2:19527/tool/example",
            "https://unrelated.test/path",
            "https://user:password@example.test/tool/example",
            "https://example.test/tool/a%2Fb",
            "https://example.test/tool/../escape",
            "wss://example.test/ws",
        ] {
            assert!(Access::new(invalid, "secret").is_err(), "{invalid}");
        }
        assert!(Access::new("https://example.test/tool/one", "").is_err());
        let access = Access::new(
            "https://example.test:443/tool/one/?the_world_lan_token=secret",
            "",
        )
        .unwrap();
        assert_eq!(access.project, "one");
        assert_eq!(access.origin.as_str(), "https://example.test/");
        assert_eq!(access.token, "secret");
        assert_eq!(
            Access::new("https://example.test/tool/%E7%A7%BB%E5%8A%A8", "token")
                .unwrap()
                .project,
            "移动"
        );
    }

    #[tokio::test]
    async fn switching_devices_invalidates_old_actions_without_exposing_tokens() {
        let desktop = DesktopSession::default();
        let open = json!({"action":"open","link":"https://example.test/tool/demo","credential":"my-token"});
        let first = desktop.dispatch(open.clone()).await.unwrap();
        assert!(!first.to_string().contains("my-token"));
        let second = desktop.dispatch(open).await.unwrap();
        assert_ne!(first["session"], second["session"]);
        let old = desktop
            .dispatch(json!({"action":"stop","session":first["session"]}))
            .await
            .unwrap_err();
        assert!(old.disconnected);
        for action in ["start", "stop", "logs", "read", "sync"] {
            assert!(desktop.dispatch(json!({"action":action,"projectId":"not_authorized","session":second["session"]})).await.is_err());
        }
        assert!(desktop
            .dispatch(json!({"action":"execute","session":second["session"]}))
            .await
            .is_err());
        desktop.disconnect();
        assert!(desktop
            .dispatch(json!({"action":"sync","session":second["session"]}))
            .await
            .is_err());
    }
}
