//! 宿主通道桥：工具 → 宿主反向 RPC 的解耦接口。
//!
//! core 侧实现 `HostChannel`（经事件总线发 host_request、等 host.respond），
//! tools 侧仅依赖本桥，避免反向依赖。

use anyhow::Result;
use serde_json::Value;
use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

#[async_trait::async_trait]
pub trait HostChannel: Send + Sync {
    /// Only hosts which negotiated the visual pointer can animate an OS action.
    fn supports_computer_pointer(&self, _stream_id: &str) -> bool {
        false
    }

    /// Check the host's single-file selection for a live chat. No filesystem
    /// access is implied by a path in a tool argument or in message text.
    fn allows_document(&self, _stream_id: &str, _canonical: &std::path::Path) -> bool {
        false
    }

    async fn request(
        &self,
        stream_id: &str,
        kind: &str,
        payload: Value,
        timeout: Duration,
    ) -> Result<Value>;
}

#[derive(Default)]
pub struct HostBridge {
    inner: std::sync::Mutex<Option<Arc<dyn HostChannel>>>,
    // The hub creates a separate bridge for each run, including child runs.
    pages: std::sync::Mutex<PageTargets>,
    // Cloned services share the same host grant. A per-turn restriction may
    // be stricter than the user's persisted conversation settings.
    pub(crate) memory_mode: std::sync::Mutex<worldbase_protocol::types::MemoryMode>,
    pub(crate) require_cli_history: std::sync::atomic::AtomicBool,
}

#[derive(Default)]
struct PageTargets {
    selected: Option<String>,
    receipts: HashMap<Option<String>, Value>,
}

enum PageUpdate {
    Observe,
    OpenBrowser,
    OpenProject,
    Activate,
    Close,
}

fn tab_id(value: &Value) -> Option<String> {
    value
        .as_str()
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(str::to_owned)
}

impl PageTargets {
    fn select(&mut self, tab: Option<String>) {
        self.receipts.remove(&None);
        self.selected = tab;
    }

    // Only actions inherit a prior observation. A fresh unqualified read
    // can deliberately observe a different page selected in the workspace.
    fn bind_action(&self, payload: &mut Value) {
        // Document extraction pins every continuation to the first host
        // receipt. A concurrent observation must not replace that binding.
        if payload.get("expectedPageTarget").is_some() {
            return;
        }
        let tab = tab_id(&payload["tabId"]).or_else(|| self.selected.clone());
        if let Some(target) = self.receipts.get(&tab) {
            payload["expectedPageTarget"] = target.clone();
        }
        if let Some(id) = tab {
            payload["tabId"] = Value::String(id);
        }
    }

    fn observe(&mut self, target: &Value, requested: Option<String>) -> Result<()> {
        let tab = tab_id(&target["tabId"]);
        anyhow::ensure!(
            tab.is_none() || requested.is_none() || tab == requested,
            "The requested page changed. Read the intended tab again."
        );
        // Mobile hosts may not provide a WebContents receipt.
        if target["webContentsId"].as_u64().unwrap_or_default() > 0
            && target["origin"]
                .as_str()
                .is_some_and(|s| !s.trim().is_empty())
        {
            self.selected = tab.or(requested);
            self.receipts.insert(self.selected.clone(), target.clone());
        }
        Ok(())
    }

    fn update(
        &mut self,
        operation: PageUpdate,
        result: &Value,
        requested: Option<String>,
    ) -> Result<()> {
        let page = |tab: &Value| matches!(tab["kind"].as_str(), Some("browser" | "project"));
        let tab = &result["tab"];
        match operation {
            PageUpdate::Observe => self.observe(&result["pageTarget"], requested)?,
            PageUpdate::OpenBrowser => {
                let Some(id) = tab_id(&result["tab_id"]) else {
                    anyhow::bail!(
                        "Browser open returned no tab id. List the workspace tabs before retrying."
                    );
                };
                self.select(Some(id));
            }
            PageUpdate::OpenProject => self.select(None),
            PageUpdate::Activate => {
                let id = tab_id(&tab["id"]).or(requested);
                self.select(if tab.is_null() || page(tab) { id } else { None });
            }
            PageUpdate::Close => {
                let id = tab_id(&tab["id"]).or(requested);
                self.receipts.remove(&id);
                if self.selected == id {
                    self.select(
                        result["tabs"]
                            .as_array()
                            .and_then(|tabs| {
                                tabs.iter().find(|tab| tab["active"] == true && page(tab))
                            })
                            .and_then(|tab| tab_id(&tab["id"])),
                    );
                }
            }
        }
        Ok(())
    }
}

impl HostBridge {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn set(&self, channel: Arc<dyn HostChannel>) {
        *self.inner.lock().unwrap() = Some(channel);
    }

    pub(crate) fn supports_computer_pointer(&self, stream_id: &str) -> bool {
        let channel = self.inner.lock().unwrap().clone();
        channel.is_some_and(|host| host.supports_computer_pointer(stream_id))
    }

    pub fn allows_document(&self, stream_id: &str, canonical: &std::path::Path) -> bool {
        let channel = self.inner.lock().unwrap().clone();
        channel.is_some_and(|host| host.allows_document(stream_id, canonical))
    }

    pub async fn request(
        &self,
        stream_id: &str,
        kind: &str,
        mut payload: Value,
        timeout: Duration,
    ) -> Result<Value> {
        let channel = self
            .inner
            .lock()
            .unwrap()
            .clone()
            .ok_or_else(|| anyhow::anyhow!("host channel not available"))?;
        // Keep unrelated RPCs and read-only tab listings out of the page state.
        let operation = match kind {
            "page_automation" => {
                if payload["action"] == "interact" {
                    self.pages.lock().unwrap().bind_action(&mut payload);
                }
                PageUpdate::Observe
            }
            "open_workspace_tab" if payload["kind"] == "browser" => PageUpdate::OpenBrowser,
            "open_project_app" => PageUpdate::OpenProject,
            "open_workspace_tab" if payload["kind"] == "project" => PageUpdate::OpenProject,
            "manage_workspace_tabs" if payload["action"] == "activate" => PageUpdate::Activate,
            "manage_workspace_tabs" if payload["action"] == "close" => PageUpdate::Close,
            _ => return channel.request(stream_id, kind, payload, timeout).await,
        };
        let requested =
            tab_id(&payload["tabId"]).or_else(|| tab_id(&payload["expectedPageTarget"]["tabId"]));
        let result = channel.request(stream_id, kind, payload, timeout).await?;
        if result["ok"] != false && result["success"] != false {
            self.pages
                .lock()
                .unwrap()
                .update(operation, &result, requested)?;
        }
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::Mutex;

    #[derive(Default)]
    struct Host(Mutex<Vec<Value>>);

    #[async_trait::async_trait]
    impl HostChannel for Host {
        async fn request(&self, _: &str, kind: &str, payload: Value, _: Duration) -> Result<Value> {
            self.0.lock().unwrap().push(payload.clone());
            Ok(match kind {
                "open_workspace_tab" => json!({"success":true, "tab_id":payload["url"]}),
                "manage_workspace_tabs" => json!({
                    "ok":true, "tab":{"id":payload["tabId"],"kind":"browser"},
                    "tabs":[{"active":true, "id":"b","kind":"browser"}]
                }),
                _ => {
                    let id = payload["tabId"].as_str().unwrap_or("visible");
                    json!({"ok":true,"pageTarget":{
                        "webContentsId":if id == "a" { 5 } else { 10 },
                        "origin":format!("https://{id}.example.org"),"tabId":id
                    }})
                }
            })
        }
    }

    #[tokio::test]
    async fn page_receipts_follow_the_requested_tab_and_are_isolated_by_run() -> Result<()> {
        let host = Arc::new(Host::default());
        let first = HostBridge::new();
        let second = HostBridge::new();
        first.set(host.clone());
        second.set(host.clone());
        let page = |payload| first.request("one", "page_automation", payload, Duration::ZERO);
        let click = json!({"action":"interact","actions":[{"type":"click","x":4,"y":5}]});
        page(json!({"action":"read","tabId":"a"})).await?;
        page(click.clone()).await?;
        page(json!({"action":"interact","tabId":"b","actions":[{"type":"find"}]})).await?;
        page(click.clone()).await?;
        first
            .request(
                "one",
                "open_workspace_tab",
                json!({"kind":"browser","url":"c"}),
                Duration::ZERO,
            )
            .await?;
        page(click.clone()).await?;
        first
            .request(
                "one",
                "manage_workspace_tabs",
                json!({"action":"close","tabId":"b"}),
                Duration::ZERO,
            )
            .await?;
        page(click.clone()).await?;
        first
            .request(
                "one",
                "manage_workspace_tabs",
                json!({"action":"activate","tabId":"a"}),
                Duration::ZERO,
            )
            .await?;
        page(click.clone()).await?;
        second
            .request("two", "page_automation", click.clone(), Duration::ZERO)
            .await?;
        page(click).await?;
        let calls = host.0.lock().unwrap();
        let target = json!({"tabId":"a","webContentsId":5,"origin":"https://a.example.org"});
        assert_eq!(calls[1]["tabId"], "a");
        assert_eq!(calls[1]["expectedPageTarget"], target);
        assert!(calls[2].get("expectedPageTarget").is_none());
        assert_eq!(calls[3]["expectedPageTarget"]["tabId"], "b");
        assert_eq!(calls[5]["tabId"], "c");
        assert!(calls[5].get("expectedPageTarget").is_none());
        assert_eq!(calls[7]["expectedPageTarget"]["tabId"], "c");
        assert_eq!(calls[9]["expectedPageTarget"], target);
        assert!(calls[10].get("tabId").is_none());
        assert!(calls[10].get("expectedPageTarget").is_none());
        assert_eq!(calls[11]["expectedPageTarget"], target);
        Ok(())
    }

    #[tokio::test]
    async fn background_open_requires_a_nonempty_id() {
        let bridge = HostBridge::new();
        bridge.set(Arc::new(Host::default()));
        let result = bridge
            .request(
                "one",
                "open_workspace_tab",
                json!({"kind":"browser","url":" "}),
                Duration::ZERO,
            )
            .await;
        assert!(result.unwrap_err().to_string().contains("no tab id"));
    }

    #[test]
    fn closing_the_current_tab_drops_its_receipt_and_selects_the_remaining_page() -> Result<()> {
        let mut pages = PageTargets::default();
        for id in ["a", "b"] {
            let target = json!({"tabId":id,"webContentsId":if id == "a" { 1 } else { 2 },"origin":"https://example.org"});
            pages.observe(&target, Some(id.to_string()))?;
        }
        let closed = json!({
            "tab":{"kind":"browser","id":"b"},
            "tabs":[{"kind":"browser","id":"a","active":true}]
        });
        pages.update(PageUpdate::Close, &closed, None)?;
        let mut action = json!({"action":"interact"});
        pages.bind_action(&mut action);
        assert_eq!(action["expectedPageTarget"]["webContentsId"], 1);
        let mut explicit = json!({"action":"interact","tabId":"b"});
        pages.bind_action(&mut explicit);
        assert!(explicit.get("expectedPageTarget").is_none());
        Ok(())
    }
}
