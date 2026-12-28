//! Optional, authenticated, local-only Electron callbacks. No TCP fallback.
//! The desktop rotates its one-use secret after each request and asks the
//! person at the desktop to authorize the operation.
use anyhow::{ensure, Context, Result};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{path::Path, time::Duration};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use worldbase_core::Hub;

pub fn capabilities(interactive: bool) -> worldbase_protocol::types::Capabilities {
    let mut caps = crate::cli_capabilities(interactive);
    // Keep folder instructions and terminal-native tools when a host is attached.
    caps.features.push("cli_desktop_host".into());
    caps.features.push("webview_automation".into());
    caps
}

#[derive(Deserialize)]
struct Endpoint {
    path: String,
    token: String,
}

fn endpoint(home: &Path) -> Result<Endpoint> {
    let path = home.join("cli-host.json");
    let meta = std::fs::symlink_metadata(&path)
        .context("请先用 --cli-host 启动同一数据目录的 WorldBase 桌面端")?;
    ensure!(meta.is_file() && meta.len() <= 4096, "桌面端连接信息无效");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        ensure!(
            meta.permissions().mode() & 0o077 == 0,
            "桌面端连接信息权限过宽"
        );
    }
    let ep: Endpoint =
        serde_json::from_slice(&std::fs::read(path)?).context("桌面连接信息格式错误")?;
    ensure!(
        ep.token.len() == 64 && ep.token.bytes().all(|b| b.is_ascii_hexdigit()),
        "桌面连接令牌无效"
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::{FileTypeExt, MetadataExt, PermissionsExt};
        let socket = std::fs::symlink_metadata(&ep.path)
            .context("找不到桌面端，请重启带 --cli-host 的桌面端")?;
        let dir = std::fs::symlink_metadata(Path::new(&ep.path).parent().context("无效路径")?)?;
        ensure!(
            Path::new(&ep.path).is_absolute()
                && socket.file_type().is_socket()
                && dir.is_dir()
                && socket.uid() == meta.uid()
                && dir.uid() == meta.uid()
                && dir.permissions().mode() & 0o077 == 0,
            "需要私有的本机桌面连接"
        );
    }
    #[cfg(windows)]
    {
        let suffix = ep
            .path
            .strip_prefix(r"\\.\pipe\worldbase-cli-")
            .context("无效的本机管道")?;
        ensure!(
            suffix.len() == 32 && suffix.bytes().all(|b| b.is_ascii_hexdigit()),
            "无效的本机管道"
        );
    }
    Ok(ep)
}

pub fn check(home: &Path) -> Result<()> {
    endpoint(home).map(drop)
}

pub async fn forward(
    hub: &Hub,
    conversation: &str,
    stream: &str,
    id: &str,
    kind: &str,
    payload: Value,
) -> Result<Value> {
    ensure!(
        matches!(
            kind,
            "page_automation"
                | "terminal_automation"
                | "open_project_app"
                | "open_workspace_tab"
                | "manage_workspace_tabs"
                | "creative.media.generate"
                | "document.draftStaged"
        ),
        "桌面端不接受该回调"
    );
    let ep = endpoint(hub.store.data_dir())?;
    let mut line = serde_json::to_vec(
        &json!({"token":ep.token,"requestKind":kind,"payload":payload,"requestId":id,"streamId":stream,"conversationId":conversation}),
    )?;
    line.push(b'\n');
    ensure!(line.len() <= 1024 * 1024, "请求过大");
    let exchange = async {
        #[cfg(unix)]
        let mut socket = tokio::net::UnixStream::connect(&ep.path).await?;
        #[cfg(windows)]
        let mut socket = tokio::net::windows::named_pipe::ClientOptions::new().open(&ep.path)?;
        socket.write_all(&line).await?;
        let mut data = Vec::new();
        BufReader::new(socket)
            .take(8 * 1024 * 1024 + 1)
            .read_until(b'\n', &mut data)
            .await?;
        ensure!(
            data.last() == Some(&b'\n') && data.len() <= 8 * 1024 * 1024,
            "桌面端返回数据不完整"
        );
        let response: Value = serde_json::from_slice(&data)?;
        if let Some(error) = response["error"].as_str() {
            anyhow::bail!("{}", error)
        }
        response
            .get("result")
            .cloned()
            .context("桌面端没有返回结果")
    };
    // The upstream timeout varies by tool. Closing the socket cancels any
    // unresolved approval as soon as the harness stops waiting for it.
    tokio::pin!(exchange);
    loop {
        tokio::select! {
            result=&mut exchange=>return result,
            _=tokio::time::sleep(Duration::from_millis(150))=>{
                ensure!(hub.pending_host_requests.lock().unwrap().contains_key(id),"请求已取消");
            }
        }
    }
}
