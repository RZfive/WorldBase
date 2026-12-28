//! 宿主通道桥：工具 → 宿主反向 RPC 的解耦接口。
//!
//! core 侧实现 `HostChannel`（经事件总线发 host_request、等 host.respond），
//! tools 侧仅依赖本桥，避免反向依赖。

use anyhow::Result;
use serde_json::Value;
use std::sync::Arc;
use std::time::Duration;

#[async_trait::async_trait]
pub trait HostChannel: Send + Sync {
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
}

impl HostBridge {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn set(&self, channel: Arc<dyn HostChannel>) {
        *self.inner.lock().unwrap() = Some(channel);
    }

    pub fn allows_document(&self, stream_id: &str, canonical: &std::path::Path) -> bool {
        let channel = self.inner.lock().unwrap().clone();
        channel.is_some_and(|host| host.allows_document(stream_id, canonical))
    }

    pub async fn request(
        &self,
        stream_id: &str,
        kind: &str,
        payload: Value,
        timeout: Duration,
    ) -> Result<Value> {
        let channel = self
            .inner
            .lock()
            .unwrap()
            .clone()
            .ok_or_else(|| anyhow::anyhow!("host channel not available"))?;
        channel.request(stream_id, kind, payload, timeout).await
    }
}
