//! One foreground run, including permission replies, host calls and cancellation.
use crate::terminal::steering::{Action, Steering};
use crate::terminal::{self, accent, clean, compact, dim, Editor, Input, Raw};
use crate::tui;
use anyhow::{bail, ensure, Context, Result};
use crossterm::event::{Event, KeyCode, KeyEventKind};
use serde_json::{json, Value};
use std::{
    io::{self, Write},
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::sync::broadcast::error::RecvError;
use worldbase_core::{agent::CLI_TOOL_PROGRESS, dispatcher, ConnectionContext, Hub};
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

struct View<'a> {
    tty: bool,
    raw: Option<Raw>,
    steering: &'a mut Steering,
    options: &'a mut crate::chat::Options,
    started: Instant,
    indicator: tui::InlineIndicator,
    printing: bool,
    tokens: Option<(u64, u64, f64)>,
    tools: usize,
}

impl<'a> View<'a> {
    fn new(
        tty: bool,
        steering: &'a mut Steering,
        options: &'a mut crate::chat::Options,
    ) -> Result<Self> {
        Ok(Self {
            tty,
            raw: tty.then(Raw::enter).transpose()?,
            steering,
            options,
            started: Instant::now(),
            indicator: tui::InlineIndicator::default(),
            printing: false,
            tokens: None,
            tools: 0,
        })
    }
    fn newline(&mut self) {
        if tui::active() {
            tui::finish_answer();
            return;
        }
        self.indicator.clear();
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
    // A new modal must never interpret pre-existing typeahead (even "y" +
    // Enter) as authorization. Keep it in the draft without submitting.
    fn preserve_typeahead(&mut self) -> Result<()> {
        let height = crossterm::terminal::size().unwrap_or((80, 24)).1;
        while crossterm::event::poll(Duration::ZERO)? {
            if self.steering.input(crossterm::event::read()?, height) == Action::Stop {
                return Err(Interrupted.into());
            }
        }
        Ok(())
    }
    fn pause<T>(&mut self, action: impl FnOnce() -> Result<T>) -> Result<T> {
        if tui::active() {
            self.preserve_typeahead()?;
        }
        self.newline();
        self.raw.take();
        let value = action()?;
        if self.tty {
            self.raw = Some(Raw::enter()?);
        }
        Ok(value)
    }
    fn tick(&mut self, activity: tui::Activity) -> Result<()> {
        if !self.tty || self.printing {
            return Ok(());
        }
        let ms = self.started.elapsed().as_millis();
        if tui::active() {
            return tui::busy(ms, activity, self.steering);
        }
        self.indicator.update(ms, activity)?;
        Ok(())
    }
    fn text(&mut self, s: &str) -> Result<()> {
        if tui::active() {
            tui::answer(s);
            return Ok(());
        }
        self.indicator.clear();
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

impl Drop for View<'_> {
    fn drop(&mut self) {
        tui::stop_tools();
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
    options: &mut crate::chat::Options,
    interactive: bool,
    steering: &mut Steering,
) -> Result<()> {
    let mut caps = crate::turn_capabilities(interactive, options.desktop, options.auth_mode());
    if tui::active() {
        caps.features.push(CLI_TOOL_PROGRESS.to_owned());
    }
    let ctx = ConnectionContext::new(caps);
    let conversation = params["conversationId"]
        .as_str()
        .context("没有会话 ID")?
        .to_owned();
    let json_lines = options.json;
    let mut view = View::new(interactive, steering, options)?;
    let sent = rpc(hub, &ctx, method::CHAT_SEND, params).await?;
    let id = sent["streamId"]
        .as_str()
        .context("chat.send 没有返回流 ID")?;
    let result = listen(hub, &ctx, id, &conversation, &mut view, json_lines).await;
    if result.is_err() {
        let _ = rpc(hub, &ctx, method::CHAT_ABORT, json!({"streamId":id})).await;
    }
    // A Done frame can beat the next input tick. Honor a last-moment edit,
    // withdrawal or stop before deciding whether to dispatch the next turn.
    if tui::active()
        && view.raw.is_some()
        && (view.steering.editing() || !view.steering.queued().is_empty())
    {
        view.preserve_typeahead()?;
    }
    result
}

// On normal completion there is no extra prompt, unless the user is editing
// a queued item. After a failed or interrupted turn require explicit resume.
pub(crate) fn review_queue(steering: &mut Steering, mut paused: bool) -> Result<bool> {
    if !paused && steering.selected().is_none() {
        return Ok(true);
    }
    let _raw = Raw::enter()?;
    while !steering.queued().is_empty() && (paused || steering.selected().is_some()) {
        tui::pending(steering, paused)?;
        let input = terminal::read_event()?;
        if tui::scroll(&input) {
            continue;
        }
        if steering.selected().is_none() {
            match input {
                Event::Key(k) if k.kind != KeyEventKind::Release => match k.code {
                    KeyCode::Enter => return Ok(true),
                    _ if k.code == KeyCode::Esc || terminal::ctrl(&k, 'c') => {
                        tui::notice("已清空待发送队列");
                        return Ok(false);
                    }
                    KeyCode::Up => {}
                    _ => continue,
                },
                Event::Mouse(m) if m.row.checked_add(4) == Some(crossterm::terminal::size()?.1) => {
                }
                _ => continue,
            }
        }
        let height = crossterm::terminal::size().unwrap_or((80, 24)).1;
        if steering.input(input, height) == Action::Stop {
            steering.close_revision();
            paused = true;
        }
    }
    Ok(!steering.queued().is_empty())
}

// Only explicit local input changes authority. Model output, queued prompts,
// and piped text never go through this command parser.
fn permission_command(text: &str) -> Option<&str> {
    let mode = text.trim().strip_prefix("/permissions ")?;
    crate::chat::APPROVAL_MODES.contains(&mode).then_some(mode)
}

#[test]
fn live_mode_switch_needs_an_exact_explicit_command() {
    assert_eq!(permission_command("/permissions auto"), Some("auto"));
    assert_eq!(permission_command("/permissions strict"), Some("strict"));
    assert_eq!(permission_command("/permissions review"), Some("review"));
    assert_eq!(permission_command("/permissions full"), Some("full"));
    for msg in [
        "auto",
        "y",
        "//permissions auto",
        "/permissions auto now",
        "任务\n/permissions auto",
        "full",
        "任务\n/permissions full",
        "/permissions full\n执行命令",
        "/permissions full now",
        "//permissions full",
    ] {
        assert_eq!(permission_command(msg), None);
    }
}

async fn switch_approval(
    hub: &Arc<Hub>,
    ctx: &ConnectionContext,
    id: &str,
    view: &mut View<'_>,
    mode: &str,
) -> Result<()> {
    let reply = rpc(
        hub,
        ctx,
        method::CHAT_SET_AUTH_MODE,
        json!({"streamId":id, "authMode":mode}),
    )
    .await?;
    ensure!(reply["updated"] == true, "本轮授权方式未更新");
    view.options.approval = Some(mode.into());
    tui::header_mode(view.options.mode_label());
    view.note(&format!("授权方式  {}", view.options.mode_label()));
    Ok(())
}

async fn steer(
    hub: &Arc<Hub>,
    ctx: &ConnectionContext,
    id: &str,
    view: &mut View<'_>,
) -> Result<()> {
    let text = if tui::active() {
        view.steering.text().unwrap_or_default().to_owned()
    } else {
        let Input::Submit(text) =
            view.pause(|| Editor::default().read("补充 › ", "Enter 发送 · Esc 返回", &[]))?
        else {
            return Ok(());
        };
        text
    };
    if text.trim().is_empty() {
        return Ok(());
    }
    if let Some(mode) = permission_command(&text) {
        switch_approval(hub, ctx, id, view, mode).await?;
        if tui::active() {
            view.steering.take();
        }
        return Ok(());
    }
    match rpc(
        hub,
        ctx,
        method::CHAT_STEER,
        json!({"streamId":id,"text":text}),
    )
    .await
    {
        Ok(answer) if answer["queued"] == true => {
            if tui::active() {
                view.steering.take();
                tui::user(&text);
            }
            view.note("↳ 补充指令已加入本轮");
        }
        Ok(_) => view.note("本轮未接收补充指令，内容仍在输入框中"),
        // Invalid corrections, e.g. oversized pastes, must not abort the run.
        Err(error) if tui::active() => view.note(&format!("补充指令未发送 · {error}")),
        Err(error) => return Err(error),
    }
    Ok(())
}

async fn read_input(
    hub: &Arc<Hub>,
    ctx: &ConnectionContext,
    id: &str,
    view: &mut View<'_>,
) -> Result<bool> {
    let fullscreen = tui::active();
    // Drain fast typing in one frame, but yield to the event stream even
    // during a continuous key repeat. Do not draw between individual keys.
    for _ in 0..if fullscreen { 128 } else { 1 } {
        let Some(input) = terminal::poll_input()? else {
            break;
        };
        if tui::scroll(&input) {
            continue;
        }
        let action = if fullscreen {
            let height = if matches!(input, Event::Mouse(_)) {
                crossterm::terminal::size().unwrap_or((80, 24)).1
            } else {
                0
            };
            view.steering.input(input, height)
        } else {
            match input {
                Event::Key(k) if k.kind != KeyEventKind::Release => match k.code {
                    _ if terminal::ctrl(&k, 'c') || k.code == KeyCode::Esc => Action::Stop,
                    KeyCode::Tab => Action::Send,
                    _ => Action::Continue,
                },
                _ => Action::Continue,
            }
        };
        match action {
            Action::Stop => return Ok(true),
            Action::Send => steer(hub, ctx, id, view).await?,
            Action::Continue => {}
        }
    }
    Ok(false)
}

async fn listen(
    hub: &Arc<Hub>,
    ctx: &ConnectionContext,
    id: &str,
    conversation: &str,
    view: &mut View<'_>,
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
    let mut model_activity = tui::Activity::Thinking;
    let mut last_answer = String::new();
    let mut callbacks = tokio::task::JoinSet::new();
    let mut active_calls = std::collections::HashMap::new();
    let mut visible_permissions = std::collections::HashSet::new();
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
                        stop = read_input(hub, ctx, id, view).await?;
                        // Concurrent calls share one indicator until the last result.
                        view.tick(if active_calls.is_empty() {
                            model_activity
                        } else {
                            tui::Activity::Tools(active_calls.len())
                        })?;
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
            ThinkingDelta { .. } | ReasoningFallback | Steered { .. } => {
                model_activity = tui::Activity::Thinking;
            }
            Delta { text } if !json_lines && !text.is_empty() => {
                model_activity = tui::Activity::Replying;
                if view.tty {
                    view.text(&text)?;
                }
                had_delta = true;
            }
            Reset => {
                model_activity = tui::Activity::Thinking;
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
                model_activity = tui::Activity::Thinking;
                view.tools += 1;
                if view.tty {
                    Redactor::default().json(&mut args);
                    let action = tui::tool_description(&name, &args);
                    if tui::active() {
                        tui::tool_start(&call_id, &name, action);
                    } else {
                        view.note(&format!("  ↳ {name}  {action}"));
                    }
                    active_calls.insert(call_id, (name, args));
                }
            }
            HostEvent { event, payload } if event == CLI_TOOL_PROGRESS && tui::active() => {
                if let (Some(id), Some(failed)) =
                    (payload["callId"].as_str(), payload["isError"].as_bool())
                {
                    if active_calls.remove(id).is_some() {
                        tui::tool_done(id, failed, payload["durationMs"].as_u64());
                    }
                }
            }
            ToolResult {
                name,
                call_id,
                is_error,
                ..
            } => {
                let pending = active_calls.remove(&call_id);
                if tui::active() {
                    if pending.is_some() {
                        tui::tool_done(&call_id, is_error, None);
                    }
                } else if is_error {
                    view.note(&format!("  × {name} 失败"))
                } else {
                    view.note(&format!("  ✓ {name}"))
                }
            }
            PermissionRequest {
                request_id,
                tool_name,
                args_summary,
                managed,
                review_status,
                review_reason,
                windows_elevation,
            } => {
                // A mode switch can race an already buffered prompt. The
                // core resolves managed requests and rechecks current policy.
                if managed
                    && matches!(view.options.auth_mode(), "auto" | "full")
                    && !windows_elevation
                {
                    continue;
                }
                if review_status.as_deref() == Some("reviewing") {
                    // The tool is already visible. Only interrupt the
                    // terminal if review hands this request to the user.
                    continue;
                }
                let answer = if view.tty && aborted.is_none() {
                    visible_permissions.insert(request_id.clone());
                    view.pause(|| {
                        if let Some(reason) = review_reason.as_deref() {
                            let note = match reason {
                                "manual" => "审核模型建议由你确认",
                                "timeout" => "模型审核超时",
                                "invalid_response" | "incomplete" => "审核模型没有给出明确结论",
                                "unavailable" => "审核模型暂时不可用",
                                "sensitive" => "审核材料含敏感信息，未发送给模型",
                                "missing_intent" => "缺少可供审核的完整任务说明",
                                "budget" => "本轮审核预算已用完",
                                _ => "此操作需要本人确认",
                            };
                            if tui::active() {
                                tui::line(note);
                            } else {
                                eprintln!("{note}");
                            }
                        }
                        let elevation = if windows_elevation {
                            " · 需要管理员权限"
                        } else {
                            ""
                        };
                        if tui::active() {
                            tui::error(&format!(
                                "允许执行？ {}{elevation}\n{}",
                                clean(&tool_name),
                                masked(&args_summary)
                            ));
                        } else {
                            eprintln!(
                                "{} {}{elevation}\n  {}",
                                accent("允许执行？"),
                                clean(&tool_name),
                                masked(&args_summary)
                            );
                        }
                        for (_, args) in active_calls.values().filter(|(n, _)| *n == tool_name) {
                            let pretty = clean(&serde_json::to_string_pretty(args)?);
                            if tui::active() {
                                tui::line(&pretty);
                            } else {
                                eprintln!("{pretty}");
                            }
                        }
                        let mut detail = if tui::active() {
                            format!(
                                "  {}{elevation} · Enter 或 Esc 拒绝 · PgUp 查看参数",
                                clean(&tool_name)
                            )
                        } else {
                            "Enter 或 Esc 拒绝".into()
                        };
                        if managed && !windows_elevation {
                            detail.push_str(
                                " · /permissions full 开启完全访问，可修改项目外文件并联网",
                            );
                        }
                        Editor::default().read("允许一次 [y/N] › ", &detail, &[])
                    })?
                } else {
                    Input::Cancel
                };
                if managed && !windows_elevation {
                    if let Input::Submit(s) = &answer {
                        if let Some(mode @ ("auto" | "full")) = permission_command(s) {
                            switch_approval(hub, ctx, id, view, mode).await?;
                            continue;
                        }
                    }
                }
                let allowed = matches!(answer, Input::Submit(s) if matches!(s.trim().to_ascii_lowercase().as_str(),"y"|"yes"|"是"));
                rpc(
                    hub,
                    ctx,
                    method::CHAT_RESPOND,
                    json!({"requestId":request_id,"allow":allowed}),
                )
                .await?;
            }
            PermissionResolved {
                request_id,
                approved,
                ..
            } => {
                if visible_permissions.remove(&request_id) || !approved {
                    view.note(if approved {
                        "  ✓ 已授权"
                    } else {
                        "  × 已拒绝"
                    });
                }
            }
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
