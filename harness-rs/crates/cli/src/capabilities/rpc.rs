//! One-shot RPC client. Shared dispatcher permissions apply even when invoked
//! from an unattended pipeline. The app-server transport owns long-lived jobs.

use super::{cell, needs_session};
use anyhow::{bail, ensure, Context, Result};
use serde_json::{json, Value};
use std::{path::Path, sync::Arc};
use worldbase_core::{dispatcher, ConnectionContext, Hub};
use worldbase_privacy::Redactor;
use worldbase_protocol::{event::EventKind, method::*};

pub(super) async fn desktop_tools(hub: &Arc<Hub>) -> Result<Value> {
    let ctx = ConnectionContext::new(crate::desktop::capabilities(true));
    let mut catalog = dispatcher::dispatch(hub, &ctx, TOOL_LIST, json!({}))
        .await
        .map_err(|error| anyhow::anyhow!("{}", safe_error(error.message)))?;
    protect(&mut catalog);
    Ok(catalog)
}

// Electron sends absolute file-picker paths, while the CLI accepts paths
// relative to -C. Keep the dispatcher's containment check for relative imports.
pub(super) fn local_params(method: &str, mut params: Value, directory: &Path) -> Result<Value> {
    ensure!(params.is_object(), "RPC 参数必须为 JSON 对象");
    match method {
        WORKSPACE_READ | WORKSPACE_LIST
            if params.get("rootPath").is_none() && params.get("root_path").is_none() =>
        {
            params["rootPath"] = json!(directory);
        }
        DOC_IMPORT | DOC_PARSE => {
            if let Some(raw) = ["path", "filePath", "file_path"]
                .iter()
                .find_map(|key| params.get(*key))
            {
                let path = Path::new(raw.as_str().context("文档路径必须为字符串")?);
                if path.is_relative() {
                    let root = directory.canonicalize()?;
                    let resolved = root
                        .join(path)
                        .canonicalize()
                        .with_context(|| format!("找不到文档 {}", path.display()))?;
                    ensure!(
                        resolved.starts_with(root),
                        "相对路径不能越出工作区，外部文件请使用绝对路径"
                    );
                    params["path"] = json!(resolved);
                }
            }
        }
        _ => {}
    }
    Ok(params)
}

pub(super) async fn call(hub: &Arc<Hub>, method: &str, params: Value) -> Result<Value> {
    ensure!(
        !needs_session(method),
        "该方法依赖持续连接或宿主，请使用 worldbase app-server。对话请使用 worldbase chat。"
    );
    ensure!(
        method != MCP_RELOAD || params["servers"].is_array(),
        "请明确提供 servers 数组。空数组会清空配置。"
    );
    if matches!(
        method,
        STUDIO_GENERATE | STUDIO_PROMPT_OPTIMIZE | DOC_REWRITE
    ) {
        crate::profiles::prepare_media(hub)?;
    }
    if method == SCHEDULE_RUN {
        let id = params["id"]
            .as_str()
            .filter(|_| params.get("task").is_none());
        let selected = if let Some(id) = id {
            Some(
                hub.scheduler
                    .list()?
                    .into_iter()
                    .find(|s| s.id == id)
                    .context("找不到指定任务")?,
            )
        } else {
            None
        };
        crate::profiles::resolve(
            hub,
            selected.as_ref().and_then(|s| s.provider_id.as_deref()),
            selected.as_ref().and_then(|s| s.model_id.as_deref()),
        )?;
    }
    // tool.list describes the interactive terminal. Raw one-shot calls that
    // execute tools must never wait for an approval they cannot answer.
    let ctx = ConnectionContext::new(crate::cli_capabilities(method == TOOL_LIST));
    let mut events = hub.event_tx.subscribe();
    let request = dispatcher::dispatch(hub, &ctx, method, params);
    tokio::pin!(request);
    let mut result = loop {
        tokio::select! {
            biased;
            response = &mut request => break response.map_err(|error| {
                anyhow::anyhow!("RPC {} · {}", error.code, safe_error(error.message))
            })?,
            frame = events.recv() => {
                if let EventKind::HostRequest { request_id, .. } = frame?.kind {
                    hub.host_respond(&request_id, json!({"error":"此操作需要桌面宿主"}));
                }
            }
        }
    };
    if matches!(method, STUDIO_GENERATE | SCHEDULE_RUN) {
        tokio::select! {
            outcome = await_job(hub, &mut events, &mut result) => outcome?,
            _ = tokio::signal::ctrl_c() => {
                let _ = dispatcher::dispatch(hub, &ctx, CHAT_ABORT, json!({"streamId":result["streamId"]})).await;
                return Err(crate::turn::Interrupted.into());
            }
        }
    }
    if method == CONVERSATION_MESSAGES {
        // Provider continuation blocks are only useful to the model adapter.
        // The public transcript already contains the visible message text.
        for row in result["messages"].as_array_mut().into_iter().flatten() {
            if let Some(parts) = row.get_mut("parts").and_then(Value::as_array_mut) {
                parts.retain(|part| matches!(part["type"].as_str(), Some("text" | "image_url")));
            }
        }
    }
    protect(&mut result);
    Ok(result)
}

// schedule.run and studio.generate acknowledge a stream, not its outcome.
// A stored task reports on the scheduler's host channel after the final
// stream event. A one-off task and an image job have no such report.
async fn await_job(
    hub: &Hub,
    events: &mut tokio::sync::broadcast::Receiver<worldbase_protocol::event::EventFrame>,
    result: &mut Value,
) -> Result<()> {
    let stream = result["streamId"].as_str().context("没有收到任务 ID")?;
    let stored = result["scheduleId"].is_string();
    let mut images = vec![];
    let mut output = vec![];
    let mut done = false;
    loop {
        let frame = if done {
            tokio::time::timeout(std::time::Duration::from_secs(5), events.recv())
                .await
                .context("任务已结束，但未收到执行报告")??
        } else {
            events.recv().await?
        };
        match frame.kind {
            EventKind::HostRequest {
                request_id,
                request_kind,
                payload,
            } => {
                let reply = match request_kind.as_str() {
                    "scheduler.progress" | "scheduler.report" => json!({"ok": true}),
                    _ => json!({"error": "此操作需要桌面宿主"}),
                };
                hub.host_respond(&request_id, reply);
                if stored
                    && request_kind == "scheduler.report"
                    && payload["conversationId"] == result["conversationId"]
                {
                    if let Some(error) = payload["error"].as_str() {
                        bail!("{}", safe_error(error.into()));
                    }
                    result["report"] = payload;
                    return Ok(());
                }
            }
            _ if frame.stream_id != stream => {}
            EventKind::ImageReady { entry } => images.push(entry),
            EventKind::AssistantMessage { content, .. } => output.push(content),
            EventKind::Done { .. } if stored => done = true,
            EventKind::Done { .. } => break,
            EventKind::Error { message } => bail!("{}", safe_error(message)),
            _ => {}
        }
    }
    if !images.is_empty() {
        result["images"] = json!(images);
    }
    if !output.is_empty() {
        result["outputText"] = json!(output.join("\n\n"));
    }
    Ok(())
}

fn safe_error(mut message: String) -> String {
    Redactor::default().mask(&mut message);
    cell(&json!(message))
}

pub(super) fn protect(result: &mut Value) {
    // A settings.get wrapper can hide the sensitive field name in 'key'.
    // Custom MCP arguments/headers and plugin configs may have arbitrary names.
    fn sensitive(key: &str) -> bool {
        let key = key.to_ascii_lowercase().replace(['-', '_'], "");
        matches!(
            key.as_str(),
            "env" | "headers" | "args" | "config" | "mcpservers" | "cookie" | "cookies"
        ) || [
            "password",
            "passphrase",
            "token",
            "secret",
            "apikey",
            "accesskey",
            "authorization",
            "privatekey",
        ]
        .iter()
        .any(|suffix| key.ends_with(suffix))
    }
    fn scrub(value: &mut Value) {
        match value {
            Value::Object(fields) => {
                let secret_value = fields
                    .get("key")
                    .and_then(Value::as_str)
                    .is_some_and(sensitive);
                for (key, child) in fields {
                    if sensitive(key) || (secret_value && key == "value") {
                        *child = json!("[REDACTED]");
                    } else if key.eq_ignore_ascii_case("baseUrl") && child.is_string() {
                        // Some providers authenticate via a query parameter.
                        if let Ok(mut url) = reqwest::Url::parse(child.as_str().unwrap_or_default())
                        {
                            let _ = url.set_username("");
                            let _ = url.set_password(None);
                            url.set_query(None);
                            url.set_fragment(None);
                            *child = json!(url.as_str());
                        }
                    } else {
                        scrub(child);
                    }
                }
            }
            Value::Array(values) => values.iter_mut().for_each(scrub),
            _ => {}
        }
    }
    let mut redactor = Redactor::default();
    redactor.json(result);
    if redactor.begin_literal_pass(vec![]) {
        redactor.json(result);
    }
    scrub(result);
}
