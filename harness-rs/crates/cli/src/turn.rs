//! One foreground run, including permission replies, host calls and cancellation.
use crate::terminal::{self, accent, clean, compact, dim, Editor, Input, Raw};
use crate::tui;
use anyhow::{bail, ensure, Context, Result};
use crossterm::event::{self, Event, KeyCode, KeyEventKind};
use serde_json::{json, Value};
use std::{
    io::{self, Write},
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::sync::broadcast::error::RecvError;
use worldbase_core::{dispatcher, ConnectionContext, Hub};
use worldbase_privacy::Redactor;
use worldbase_protocol::{
    event::{EventFrame, EventKind, SubagentStatus},
    method,
};

#[derive(Debug)]
pub struct Interrupted;
impl std::fmt::Display for Interrupted {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("已停止本轮")
    }
}
impl std::error::Error for Interrupted {}

fn masked(text: &str) -> String {
    let mut s = clean(text);
    Redactor::default().mask(&mut s);
    s
}

// Use a positive schema. Raw frames can include private provider continuation
// blocks, host payloads, credentials, large tool outputs and image data.
fn public_event(f: &EventFrame, conversation: &str) -> Option<Value> {
    use EventKind::*;
    let mut data = match &f.kind {
        Start { model } => json!({"model":model}),
        Delta { text } => json!({"text":text}),
        AssistantMessage { content, .. } => json!({"content":content}),
        ToolCall { name, call_id, .. } => json!({"name":name,"callId":call_id}),
        ToolResult {
            name,
            call_id,
            is_error,
            ..
        } => json!({"name":name,"callId":call_id,"isError":is_error}),
        SubagentUpdate { task, .. } => json!({"taskId":task.task_id,"status":task.status}),
        Notice { text } => json!({"text":masked(text)}),
        Usage {
            total_input_tokens,
            total_output_tokens,
            total_cost,
            ..
        } => json!({"input":total_input_tokens,"output":total_output_tokens,"cost":total_cost}),
        Error { message } => json!({"message":masked(message)}),
        Done { stop_reason } => json!({"stopReason":stop_reason}),
        Reset => json!({}),
        _ => return None,
    };
    data["kind"] = json!(f.kind.type_name());
    data["conversationId"] = json!(conversation);
    data["streamId"] = json!(f.stream_id);
    data["seq"] = json!(f.seq);
    Some(data)
}

fn ask(payload: &Value) -> Result<Value> {
    let mut replies = vec![];
    for q in payload["questions"].as_array().context("无效问题")? {
        let title = clean(q["question"].as_str().context("问题缺少标题")?);
        let mut options: Vec<_> = q["options"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(clean)
            .collect();
        options.push("其他 · 输入自己的回答".into());
        if tui::active() {
            tui::line(&format!("? {title}"));
        } else {
            eprintln!("{} {title}", accent("?"));
        }
        let Some(index) = terminal::choose("选择回答", &options)? else {
            return Ok(Value::Null);
        };
        let answer = if index + 1 == options.len() {
            let Input::Submit(value) =
                Editor::default().read("› ", "Enter 确认 · Esc 取消", &[])?
            else {
                return Ok(Value::Null);
            };
            value
        } else {
            options.remove(index)
        };
        if tui::active() {
            tui::user(&answer);
        } else {
            eprintln!("  › {answer}");
        }
        replies.push(json!({"id":q["id"],"answer":answer}));
    }
    Ok(json!({"answers":replies}))
}

struct View {
    tty: bool,
    raw: Option<Raw>,
    started: Instant,
    busy: bool,
    printing: bool,
    tokens: Option<(u64, u64, f64)>,
    tools: usize,
}

impl View {
    fn new(tty: bool) -> Result<Self> {
        Ok(Self {
            tty,
            raw: tty.then(Raw::enter).transpose()?,
            started: Instant::now(),
            busy: false,
            printing: false,
            tokens: None,
            tools: 0,
        })
    }
    fn clear(&mut self) {
        if self.busy {
            eprint!("\r\x1b[2K");
            self.busy = false
        }
    }
    fn newline(&mut self) {
        if tui::active() {
            tui::finish_answer();
            return;
        }
        self.clear();
        if self.printing {
            print!("\r\n");
            self.printing = false;
        }
    }
    fn note(&mut self, s: &str) {
        if tui::active() {
            tui::notice(s);
            return;
        }
        if self.tty {
            self.newline();
            eprint!("{}\r\n", dim(&clean(s).replace('\n', "\r\n")));
        }
    }
    fn pause<T>(&mut self, action: impl FnOnce() -> Result<T>) -> Result<T> {
        self.newline();
        self.raw.take();
        let value = action()?;
        if self.tty {
            self.raw = Some(Raw::enter()?);
        }
        Ok(value)
    }
    fn tick(&mut self) -> Result<()> {
        if !self.tty || self.printing {
            return Ok(());
        }
        let ms = self.started.elapsed().as_millis();
        let mark = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"][(ms / 100 % 10) as usize];
        let width = crossterm::terminal::size()
            .unwrap_or((80, 24))
            .0
            .saturating_sub(4);
        let status = compact(
            &format!("工作中  {}s  ·  Tab 补充指令  ·  Esc 停止", ms / 1000),
            width as usize,
        );
        if tui::active() {
            return tui::busy(mark, &status);
        }
        eprint!("\r\x1b[2K{} {}", accent(mark), dim(&status));
        self.busy = true;
        Ok(())
    }
    fn text(&mut self, s: &str) -> Result<()> {
        if tui::active() {
            tui::answer(s);
            return Ok(());
        }
        self.clear();
        let s = clean(s);
        if self.tty {
            if !self.printing {
                print!("{} ", accent("●"));
            }
            print!("{}", s.replace('\n', "\r\n"));
            self.printing = true;
        } else {
            print!("{s}");
        }
        io::stdout().flush()?;
        Ok(())
    }
    fn finish(&mut self) {
        self.newline();
        if self.tty {
            let mut info = format!(
                "  {:.1}s · {} 次工具调用",
                self.started.elapsed().as_secs_f32(),
                self.tools
            );
            if let Some((i, o, c)) = self.tokens {
                info.push_str(&format!(" · {i} 输入 / {o} 输出 · 费用 {c:.5}"));
            }
            self.note(&info);
        }
    }
}

impl Drop for View {
    fn drop(&mut self) {
        self.newline();
    }
}

async fn rpc(
    hub: &Arc<Hub>,
    ctx: &ConnectionContext,
    method: &str,
    params: Value,
) -> Result<Value> {
    dispatcher::dispatch(hub, ctx, method, params)
        .await
        .map_err(|e| anyhow::anyhow!("{}", masked(&e.message)))
}

pub async fn send(
    hub: &Arc<Hub>,
    params: Value,
    json_lines: bool,
    interactive: bool,
    desktop: bool,
) -> Result<()> {
    let caps = if desktop {
        crate::desktop::capabilities(interactive)
    } else {
        crate::cli_capabilities(interactive)
    };
    let ctx = ConnectionContext::new(caps);
    let conversation = params["conversationId"]
        .as_str()
        .context("没有会话 ID")?
        .to_owned();
    let mut view = View::new(interactive)?;
    let sent = rpc(hub, &ctx, method::CHAT_SEND, params).await?;
    let id = sent["streamId"]
        .as_str()
        .context("chat.send 没有返回流 ID")?;
    let result = listen(hub, &ctx, id, &conversation, &mut view, json_lines).await;
    if result.is_err() {
        let _ = rpc(hub, &ctx, method::CHAT_ABORT, json!({"streamId":id})).await;
    }
    result
}

async fn steer(hub: &Arc<Hub>, ctx: &ConnectionContext, id: &str, view: &mut View) -> Result<()> {
    let extra = view.pause(|| Editor::default().read("补充 › ", "Enter 发送 · Esc 返回", &[]))?;
    if let Input::Submit(text) = extra {
        if !text.trim().is_empty() {
            let answer = rpc(
                hub,
                ctx,
                method::CHAT_STEER,
                json!({"streamId":id,"text":text}),
            )
            .await?;
            if answer["queued"] == true {
                if tui::active() {
                    tui::user(&text);
                }
                view.note("↳ 补充指令已加入本轮");
            } else {
                view.note("本轮已结束，补充指令未发送");
            }
        }
    }
    Ok(())
}

async fn listen(
    hub: &Arc<Hub>,
    ctx: &ConnectionContext,
    id: &str,
    conversation: &str,
    view: &mut View,
    json_lines: bool,
) -> Result<()> {
    use EventKind::*;
    let channel = hub.register_stream(id);
    let mut rx = channel.tx.subscribe();
    let mut backlog = std::collections::VecDeque::from(channel.replay(-1).await);
    let mut next_seq = 0;
    let mut ticker = tokio::time::interval(Duration::from_millis(65));
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let interrupt = tokio::signal::ctrl_c();
    tokio::pin!(interrupt);
    let mut aborted = None;
    let mut had_delta = false;
    let mut last_answer = String::new();
    let mut callbacks = tokio::task::JoinSet::new();
    let mut active_calls = std::collections::HashMap::new();
    loop {
        let frame = if let Some(f) = backlog.pop_front() {
            f
        } else {
            let mut stop = false;
            let received = tokio::select! {
                f=rx.recv()=> Some(f),
                _=&mut interrupt,if aborted.is_none()=> {stop=true;None}
                _=ticker.tick()=> {
                    if let Some(start)=aborted {
                        if Instant::now().duration_since(start)>Duration::from_secs(4) {return Err(Interrupted.into())}
                    } else if view.tty {
                        view.tick()?;
                        if event::poll(Duration::ZERO)? {
                            let input=event::read()?;
                            if !tui::scroll(&input) {
                                if let Event::Key(k)=input {
                                    if k.kind != KeyEventKind::Release {
                                        if terminal::ctrl(&k,'c') || k.code==KeyCode::Esc {
                                            stop=true;
                                        } else if k.code==KeyCode::Tab {
                                            steer(hub,ctx,id,view).await?;
                                        }
                                    }
                                }
                            }
                        }
                    }
                    None
                }
            };
            if stop {
                let _ = rpc(hub, ctx, method::CHAT_ABORT, json!({"streamId":id})).await?;
                aborted = Some(Instant::now());
                view.note("正在停止…");
            }
            match received {
                None => continue,
                Some(Ok(f)) => f,
                Some(Err(RecvError::Closed)) => bail!("事件流意外关闭"),
                Some(Err(RecvError::Lagged(_))) => {
                    backlog = channel.replay(next_seq as i64 - 1).await.into();
                    ensure!(!backlog.is_empty(), "无法恢复事件流");
                    continue;
                }
            }
        };
        if frame.seq < next_seq {
            continue;
        }
        ensure!(
            frame.seq == next_seq,
            "事件超过回放窗口，请用 worldbase resume 查看会话"
        );
        next_seq += 1;
        if json_lines {
            if let Some(public) = public_event(&frame, conversation) {
                println!("{public}");
            }
        }
        match frame.kind {
            Start { model } if !tui::active() => {
                view.note(&format!("  {model}  ·  Esc 停止  ·  Tab 补充指令"))
            }
            Delta { text } if !json_lines => {
                if view.tty {
                    view.text(&text)?;
                }
                had_delta = true;
            }
            Reset => {
                tui::retry();
                had_delta = false;
                last_answer.clear();
                view.note("连接已重试，以下为重新生成的内容");
            }
            AssistantMessage { content, .. } if !json_lines => {
                if view.tty && !had_delta && !content.is_empty() {
                    view.text(&content)?;
                }
                if !content.is_empty() {
                    last_answer = content;
                }
                view.newline();
                had_delta = false;
            }
            ToolCall {
                call_id,
                name,
                mut args,
            } => {
                view.tools += 1;
                if view.tty {
                    Redactor::default().json(&mut args);
                    let target = [
                        "command",
                        "path",
                        "file_path",
                        "pattern",
                        "query",
                        "project_id",
                    ]
                    .iter()
                    .find_map(|&k| args[k].as_str())
                    .unwrap_or("");
                    view.note(&format!("  ↳ {name}  {}", compact(target, 120)));
                    active_calls.insert(call_id, (name, args));
                }
            }
            ToolResult {
                name,
                call_id,
                is_error,
                ..
            } => {
                active_calls.remove(&call_id);
                if is_error {
                    view.note(&format!("  × {name} 失败"))
                } else {
                    view.note(&format!("  ✓ {name}"))
                }
            }
            PermissionRequest {
                request_id,
                tool_name,
                args_summary,
                review_status,
                windows_elevation,
                ..
            } => {
                if review_status.as_deref() == Some("reviewing") {
                    view.note(&format!("  正在审核 {tool_name}"));
                    continue;
                }
                let allowed = if view.tty && aborted.is_none() {
                    view.pause(||{
                        let elevation=if windows_elevation {" · 需要管理员权限"} else {""};
                        if tui::active() {
                            tui::error(&format!("允许执行？ {}{elevation}\n{}",clean(&tool_name),masked(&args_summary)));
                        } else {
                            eprintln!("{} {}{elevation}\n  {}",accent("允许执行？"),clean(&tool_name),masked(&args_summary));
                        }
                        for (_,args) in active_calls.values().filter(|(n,_)| *n==tool_name) {
                            let pretty=clean(&serde_json::to_string_pretty(args)?);
                            if tui::active(){tui::line(&pretty);} else { eprintln!("{pretty}"); }
                        }
                        let detail = if tui::active() {
                            format!("  {}{elevation} · Enter 或 Esc 拒绝 · PgUp 查看参数",clean(&tool_name))
                        } else { "Enter 或 Esc 拒绝".into() };
                        let answer=Editor::default().read("允许一次 [y/N] › ",&detail,&[])?;
                        Ok(matches!(answer,Input::Submit(s) if matches!(s.trim().to_ascii_lowercase().as_str(),"y"|"yes"|"是")))
                    })?
                } else {
                    false
                };
                rpc(
                    hub,
                    ctx,
                    method::CHAT_RESPOND,
                    json!({"requestId":request_id,"allow":allowed}),
                )
                .await?;
            }
            PermissionResolved { approved, .. } => view.note(if approved {
                "  ✓ 已授权"
            } else {
                "  × 已拒绝"
            }),
            HostRequest {
                request_id,
                request_kind,
                payload,
            } => {
                if ctx.capabilities.has("cli_desktop_host")
                    && request_kind != "ask_user"
                    && aborted.is_none()
                {
                    view.note(&format!("  ⤴ 请在桌面端确认 {request_kind}"));
                    let hub = hub.clone();
                    let conversation = conversation.to_owned();
                    let stream = id.to_owned();
                    callbacks.spawn(async move {
                        let response = crate::desktop::forward(
                            &hub,
                            &conversation,
                            &stream,
                            &request_id,
                            &request_kind,
                            payload,
                        )
                        .await
                        .unwrap_or_else(
                            |e| json!({"ok":false,"success":false,"error":masked(&e.to_string())}),
                        );
                        hub.host_respond(&request_id, response);
                    });
                    continue;
                }
                let reply = if view.tty && request_kind == "ask_user" && aborted.is_none() {
                    view.pause(|| ask(&payload))?
                } else {
                    json!({"ok":false,"success":false,"error":format!("终端未连接所需宿主 {request_kind}")})
                };
                hub.host_respond(&request_id, reply);
            }
            Usage {
                total_input_tokens,
                total_output_tokens,
                total_cost,
                ..
            } => view.tokens = Some((total_input_tokens, total_output_tokens, total_cost)),
            Notice { text } => view.note(&format!("  · {}", masked(&text))),
            SubagentUpdate { task, .. } => {
                let state = match task.status {
                    SubagentStatus::Queued => "等待",
                    SubagentStatus::Completed => "完成",
                    SubagentStatus::Failed => "失败",
                    SubagentStatus::Cancelled => "停止",
                    _ => continue,
                };
                view.note(&format!(
                    "  ◇ 子任务 {} · {state}  {}",
                    task.index + 1,
                    compact(&masked(&task.description), 90)
                ));
            }
            Error { message } => {
                if aborted.is_some() {
                    return Err(Interrupted.into());
                }
                bail!("{}", masked(&message))
            }
            Done { stop_reason } => {
                if !json_lines && !view.tty && !last_answer.is_empty() {
                    println!("{}", clean(&last_answer));
                }
                view.finish();
                if aborted.is_some() || stop_reason == "aborted" {
                    return Err(Interrupted.into());
                }
                let (ok, reason, _) = crate::coding::completion_status(stop_reason);
                ensure!(ok, "本轮未完成（{reason}）");
                return Ok(());
            }
            _ => {}
        }
    }
}
