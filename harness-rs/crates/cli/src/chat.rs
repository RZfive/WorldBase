mod guided;
mod memories;
mod provider;
use crate::commands;
use crate::tui;
use crate::tui::output;
use crate::{
    account, capabilities, profiles, session,
    terminal::{self, accent, clean, compact, dim, steering::Steering, Editor, Input},
    turn,
};
use anyhow::{bail, ensure, Context, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use std::{
    io::{self, IsTerminal, Read},
    path::{Path, PathBuf},
    sync::Arc,
};
use worldbase_core::Hub;
use worldbase_protocol::types::ConversationMeta;

// "auto" is the old sandboxed policy. Parse it for existing scripts, but
// never offer it as a fourth choice or alias it to full access.
pub const APPROVAL_MODES: [&str; 4] = ["strict", "review", "full", "auto"];

pub fn approval_parser() -> clap::builder::PossibleValuesParser {
    use clap::builder::{PossibleValue, PossibleValuesParser};
    PossibleValuesParser::new(
        APPROVAL_MODES.map(|mode| PossibleValue::new(mode).hide(mode == "auto")),
    )
}

#[derive(clap::Args, Default, PartialEq)]
pub struct Args {
    /// 消息。使用 - 或管道读取标准输入
    pub message: Option<String>,
    #[command(flatten)]
    pub options: Options,
}

#[derive(clap::Args, Default, PartialEq)]
pub struct Options {
    /// 使用全屏终端，发送初始消息后继续对话
    #[arg(long, conflicts_with = "no_tui")]
    pub tui: bool,
    /// 使用行式终端，保留系统滚动历史
    #[arg(long)]
    pub no_tui: bool,
    /// 工作目录，等同 -C
    #[arg(short, long)]
    pub workspace: Option<PathBuf>,
    /// 新会话标题
    #[arg(short, long)]
    pub title: Option<String>,
    /// 指定供应商 ID，使用 models 查看
    #[arg(long)]
    provider: Option<String>,
    /// 本次对话使用的模型
    #[arg(short, long)]
    model: Option<String>,
    /// 指定桌面端共享的 Agent ID
    #[arg(long)]
    agent: Option<String>,
    /// 选择技能，可重复
    #[arg(long = "skill")]
    skills: Vec<String>,
    /// 附加本地图片，仅首轮，可重复
    #[arg(short, long = "image", value_name = "PATH")]
    images: Vec<PathBuf>,
    /// 增加允许访问的工作目录
    #[arg(long = "add-dir", value_name = "DIR")]
    extra: Vec<PathBuf>,
    /// 绑定受管项目
    #[arg(long)]
    project: Option<String>,
    /// strict 严格模式（默认），review 自动审批（推荐），full 完全访问，可直接执行本机命令、修改项目外文件并联网
    #[arg(long, value_parser = approval_parser())]
    pub(super) approval: Option<String>,
    /// 指定子代理协作方式
    #[arg(long,value_parser=["auto","parallel","team","off"])]
    subagents: Option<String>,
    /// 仅暴露指定工具，以逗号分隔
    #[arg(long, value_delimiter = ',')]
    allowed_tools: Vec<String>,
    /// 计划模式，只向模型开放读取工作区、提问和提交计划的工具
    #[arg(long)]
    plan: bool,
    /// 编辑后要求编码验证
    #[arg(long)]
    require_verification: bool,
    /// 兼容旧用法。默认跟随全局记忆设置，单独指定此项时不额外查找对话历史
    #[arg(long)]
    memory: bool,
    /// 关闭当前会话的长期记忆和跨对话访问，也适用于以后恢复此会话
    #[arg(long, conflicts_with_all=["memory","memory_history","memory_read_only"])]
    no_memory: bool,
    /// 当前会话的记忆只读，不自动更新，已关闭的会话仍保持关闭
    #[arg(long)]
    memory_read_only: bool,
    /// 本次允许模型查找当前身份可见的其他本地对话，仍受已有权限限制
    #[arg(long, conflicts_with = "no_memory_history")]
    memory_history: bool,
    /// 本次不查找其他会话，即使已在设置中授权
    #[arg(long)]
    no_memory_history: bool,
    /// 启用系统屏幕观察与输入工具，需终端交互和系统授权
    #[arg(long)]
    computer_use: bool,
    /// 接入以 --cli-host 启动的桌面端，由桌面确认页面、标签、终端及媒体操作
    #[arg(long)]
    pub(super) desktop: bool,
    /// 指定推理强度
    #[arg(long, value_parser=profiles::EFFORTS)]
    effort: Option<String>,
    /// 按行输出公开事件 JSON，关闭交互
    #[arg(long)]
    pub(super) json: bool,
}

impl Options {
    pub fn auth_mode(&self) -> &str {
        self.approval.as_deref().unwrap_or("strict")
    }

    pub fn mode_label(&self) -> String {
        let mode = match (self.plan, self.auth_mode()) {
            (true, _) => "只读计划",
            (_, "review") => "自动审批",
            (_, "full") => "完全访问",
            (_, "auto") => "沙箱内自动执行（兼容）",
            _ => "严格模式",
        };
        if self.desktop {
            format!("桌面已接入  ·  {mode}")
        } else {
            mode.into()
        }
    }

    // Arguments before 'exec', 'chat' or 'resume' must not silently disappear.
    // Global clap flags would collide with the legacy coding/models commands.
    pub fn inherit(&mut self, outer: Self) -> Result<()> {
        self.workspace = self.workspace.take().or(outer.workspace);
        self.title = self.title.take().or(outer.title);
        self.provider = self.provider.take().or(outer.provider);
        self.model = self.model.take().or(outer.model);
        self.agent = self.agent.take().or(outer.agent);
        self.project = self.project.take().or(outer.project);
        self.approval = self.approval.take().or(outer.approval);
        self.subagents = self.subagents.take().or(outer.subagents);
        self.effort = self.effort.take().or(outer.effort);
        self.skills.splice(0..0, outer.skills);
        self.images.splice(0..0, outer.images);
        self.extra.splice(0..0, outer.extra);
        ensure!(
            self.allowed_tools.is_empty() || outer.allowed_tools.is_empty(),
            "请把 --allowed-tools 合并到子命令同一侧"
        );
        self.allowed_tools.extend(outer.allowed_tools);
        self.plan |= outer.plan;
        self.require_verification |= outer.require_verification;
        self.memory |= outer.memory;
        self.memory_history |= outer.memory_history;
        self.no_memory |= outer.no_memory;
        self.memory_read_only |= outer.memory_read_only;
        self.no_memory_history |= outer.no_memory_history;
        self.validate_memory_flags()?;
        self.computer_use |= outer.computer_use;
        self.desktop |= outer.desktop;
        self.json |= outer.json;
        self.tui |= outer.tui;
        self.no_tui |= outer.no_tui;
        Ok(())
    }

    fn validate_memory_flags(&self) -> Result<()> {
        ensure!(
            !self.no_memory || !(self.memory || self.memory_history || self.memory_read_only),
            "--no-memory 不能和启用或只读记忆的选项同时使用"
        );
        ensure!(
            !(self.memory_history && self.no_memory_history),
            "跨会话权限选项冲突"
        );
        Ok(())
    }

    fn memory_limit(&self) -> worldbase_protocol::types::MemoryMode {
        use worldbase_protocol::types::MemoryMode;
        if self.no_memory {
            MemoryMode::Off
        } else if self.memory_read_only {
            MemoryMode::ReadOnly
        } else {
            MemoryMode::Normal
        }
    }

    fn memory_grants(&self, allowed: &[String], saved_history: bool) -> (bool, bool) {
        let local = !self.plan && !self.no_memory;
        let history = local
            && !self.no_memory_history
            && (self.memory_history || (saved_history && !self.memory))
            && (allowed.is_empty() || allowed.iter().any(|name| name == "search_conversations"));
        (local, history)
    }

    fn tools(&self) -> Result<Vec<String>> {
        let allow = if self.allowed_tools.is_empty() {
            vec![]
        } else {
            crate::coding::parse_allowed_tools(&self.allowed_tools.join(","))?
        };
        if !self.plan {
            return Ok(allow);
        }
        let read = [
            "read_workspace_file",
            "list_workspace_files",
            "glob_workspace",
            "grep_workspace",
            "ask_user",
            "finish_task",
        ];
        let tools: Vec<_> = read
            .into_iter()
            .filter(|name| allow.is_empty() || allow.iter().any(|s| s == name))
            .map(str::to_owned)
            .collect();
        ensure!(
            !tools.is_empty(),
            "--allowed-tools 未包含计划模式可用的工具"
        );
        Ok(tools)
    }
}

fn selection(hub: &Hub, opts: &Options) -> Result<profiles::Selection> {
    let agent = opts
        .agent
        .as_deref()
        .map(|id| {
            hub.store
                .get_agent(id)?
                .context("找不到指定 Agent，请用 worldbase agents 查看")
        })
        .transpose()?;
    let provider = opts.provider.as_deref().or_else(|| {
        agent
            .as_ref()?
            .provider_id
            .as_deref()
            .filter(|s| !s.is_empty())
    });
    let model = opts.model.as_deref().or_else(|| {
        if opts.provider.is_some() {
            return None;
        }
        agent
            .as_ref()?
            .model_id
            .as_deref()
            .filter(|s| !s.is_empty())
    });
    profiles::resolve(hub, provider, model)
}

fn model_label(hub: &Hub, opts: &Options) -> String {
    match selection(hub, opts) {
        Ok(s) => format!(
            "{} / {} · {}",
            s.provider_id.as_deref().unwrap_or_default(),
            s.model,
            s.source
        ),
        Err(e) => format!("未就绪 · {e}"),
    }
}

pub fn status(hub: &Hub, root: &Path, opts: &Options) -> Result<()> {
    let home = hub.store.data_dir();
    for (label, value) in [
        ("账号", account::summary(home)),
        ("模型", model_label(hub, opts)),
        (
            "思考强度",
            opts.effort.as_deref().unwrap_or("auto").to_owned(),
        ),
        ("工作区", root.canonicalize()?.display().to_string()),
        ("数据", home.display().to_string()),
        (
            "供应商配置",
            profiles::config_path(hub).display().to_string(),
        ),
        ("Agent", opts.agent.clone().unwrap_or_else(|| "默认".into())),
        ("授权", opts.mode_label()),
        ("技能", opts.skills.join(" · ")),
    ] {
        if !value.is_empty() {
            output!("  {label}  {}", clean(&value));
        }
    }
    Ok(())
}

fn image_part(root: &Path, path: &Path) -> Result<Value> {
    let path = root.join(path);
    let file =
        std::fs::File::open(&path).with_context(|| format!("打不开图片 {}", path.display()))?;
    ensure!(file.metadata()?.is_file(), "图片必须是普通文件");
    let mut bytes = vec![];
    let max = 10 * 1024 * 1024;
    file.take(max + 1).read_to_end(&mut bytes)?;
    ensure!(bytes.len() <= max as usize, "每张图片不能超过 10 MiB");
    let kind = if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        "png"
    } else if bytes.starts_with(b"\xff\xd8\xff") {
        "jpeg"
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        "webp"
    } else if bytes.starts_with(b"GIF8") {
        "gif"
    } else {
        bail!("图片格式需为 PNG、JPEG、WebP 或 GIF")
    };
    Ok(
        json!({"type":"image_url","image_url":{"url":format!("data:image/{kind};base64,{}",STANDARD.encode(bytes))}}),
    )
}

struct Chat {
    hub: Arc<Hub>,
    root: PathBuf,
    opts: Options,
    current: Option<ConversationMeta>,
    memories: memories::Control,
}

impl Chat {
    fn current_id(&self) -> Result<&str> {
        Ok(&self.current.as_ref().context("请先发送一条消息")?.id)
    }

    async fn submit(&mut self, text: &str) -> Result<()> {
        // The outbox belongs to this conversation only. Each queued message
        // is an ordinary chat turn with its own authorization and attachments.
        // Never pass queued text through the local slash-command dispatcher.
        let mut steering = Steering::default();
        let mut result = self.submit_turn(text, &mut steering).await;
        while !steering.queued().is_empty() {
            let paused = result.is_err();
            if let Err(error) = &result {
                tui::error(&format!("{error:#}"));
                result = Ok(());
            }
            if !turn::review_queue(&mut steering, paused)? {
                break;
            }
            let Some(next) = steering.pop_next() else {
                break;
            };
            self.update_header();
            tui::user(&next);
            result = self.submit_turn(&next, &mut steering).await;
        }
        if let Some(draft) = steering.take().filter(|text| !text.is_empty()) {
            tui::save_followup(draft);
        }
        result
    }

    async fn submit_turn(&mut self, text: &str, steering: &mut Steering) -> Result<()> {
        let opts = &mut self.opts;
        let tty = terminal::is_tty() && !opts.json;
        ensure!(!text.trim().is_empty(), "消息不能为空");
        ensure!(tty || !opts.computer_use, "--computer-use 需要交互式终端");
        let s = selection(&self.hub, opts)?;
        let allowed = opts.tools()?;
        opts.validate_memory_flags()?;
        let store = &self.hub.store;
        let saved_history = store.memory_preferences().is_ok_and(|p| p.cli_history);
        let (local_memory, history) = opts.memory_grants(&allowed, saved_history);
        let limit = opts.memory_limit();
        let sections = if opts.plan {
            vec!["Only inspect the selected workspace and propose a concrete plan. Ask for clarification where needed. Do not perform changes."]
        } else {
            vec![]
        };
        let mut parts = Vec::new();
        if !opts.images.is_empty() {
            ensure!(opts.images.len() <= 8, "每轮最多 8 张图片");
            parts.push(json!({"type":"text","text":text}));
            for path in &opts.images {
                parts.push(image_part(&self.root, path)?);
            }
        }
        let mut instructions = vec![];
        for name in &opts.skills {
            let skill = self
                .hub
                .skills
                .get(name)?
                .with_context(|| format!("找不到技能 {name}"))?;
            instructions.push(
                self.hub
                    .skills
                    .prompt_content(&skill)
                    .context("技能内容为空")?,
            );
        }
        if let Some(project) = &opts.project {
            ensure!(
                self.hub
                    .projects
                    .list_projects()?
                    .iter()
                    .any(|p| p.id == *project),
                "找不到托管项目 {project}"
            );
        }
        if self.current.is_none() {
            let title = opts.title.clone().unwrap_or_else(|| compact(text, 52));
            let c = self.hub.store.create_conversation_with_memory(
                &title,
                opts.agent.as_deref(),
                self.memories
                    .initial
                    .narrow(limit.can_read(), limit.can_update()),
            )?;
            session::remember(&self.hub.store, &c.id, &self.root)?;
            self.current = Some(c);
        }
        let id = &self.current.as_ref().unwrap().id;
        if limit != worldbase_protocol::types::MemoryMode::Normal {
            store.restrict_conversation_memory(id, limit)?;
        }
        let history = history && store.live_memory_mode(Some(id)).can_read();
        let params = json!({
            "conversationId":id,"text":text,"contentParts":parts,
            "agentId":opts.agent,"model":s.model,"providerId":s.provider_id,
            "workspaceRoot":self.root,"additionalWorkspaceRoots":opts.extra,"targetProjectId":opts.project,
            "authMode":opts.auth_mode(),"approvalIntent":text,
            "subagents":{"mode":if opts.plan {"off"} else {opts.subagents.as_deref().unwrap_or("auto")}},
            "activeSkillContents":instructions,"allowedToolNames":allowed,"systemPromptSections":sections,
            "codingMode":opts.require_verification && !opts.plan,"computerUseEnabled":opts.computer_use,
            // The protocol adapters gate effort (including explicit "none") on
            // enableThinking. In auto mode inherit both switches from the route.
            "enableThinking":opts.effort.as_ref().map(|_| true),
            "persistentReasoning":opts.effort.as_ref().map(|_| false),
            "reasoningEffort":opts.effort,"localMemoryText":local_memory.then_some(text),
            "folderMemory":local_memory, "crossConversationRecall":history,
            "memoryMode":limit,"requireCliHistory":history && !opts.memory_history
        });
        opts.images.clear();
        // Only query a desktop-owned index for this authorized conversation.
        // An absent or stale index always keeps the local search path.
        let _index =
            (local_memory && limit.can_read() && store.live_memory_mode(Some(id)).can_read())
                .then(|| profiles::embedding::allow_index_query(&self.hub, id))
                .flatten();
        turn::send(&self.hub, params, opts, tty, steering).await?;
        let publish_history = history
            && (opts.memory_history || store.memory_preferences().is_ok_and(|p| p.cli_history));
        session::publish(store, id, publish_history);
        Ok(())
    }

    async fn resume(&mut self, selector: &str, fork: bool, preview: bool) -> Result<()> {
        let store = &self.hub.store;
        let id = if selector.is_empty() {
            let rows = session::rows(store, "", 100)?;
            ensure!(!rows.is_empty(), "没有可恢复的会话");
            let labels = rows.iter().map(session::label).collect::<Vec<_>>();
            let Some(index) = terminal::choose("继续会话", &labels)? else {
                return Ok(());
            };
            rows[index].id.clone()
        } else {
            selector.to_owned()
        };
        let c = session::resume(&self.hub, &id, &self.root, fork).await?;
        self.opts.agent.clone_from(&c.agent_id);
        if tui::active() {
            tui::reset();
            tui::notice(&format!(
                "{}  {}",
                if fork { "分支" } else { "继续" },
                session::label(&c)
            ));
            session::history(store, &c.id, 100)?;
        } else if preview {
            output!("{} {}", accent("继续"), session::label(&c));
            session::history(store, &c.id, 6)?;
        }
        self.current = Some(c);
        self.memories = Default::default();
        Ok(())
    }

    fn model(&mut self, args: &str) -> Result<()> {
        let (provider, model) = match args.split_whitespace().collect::<Vec<_>>().as_slice() {
            [] => return provider::pick_model(self, &profiles::choices(&self.hub)?, true),
            ["auto"] => (None, None),
            [model] => (self.opts.provider.clone(), Some(model.to_string())),
            [p, m] => (Some(p.to_string()), Some(m.to_string())),
            _ => bail!("用法 /model [供应商 ID] 模型名"),
        };
        self.set_model(provider, model)
    }

    fn set_model(&mut self, provider: Option<String>, model: Option<String>) -> Result<()> {
        let old = (self.opts.provider.take(), self.opts.model.take());
        (self.opts.provider, self.opts.model) = (provider, model);
        let route = match selection(&self.hub, &self.opts) {
            Ok(s) => s,
            Err(err) => {
                (self.opts.provider, self.opts.model) = old;
                return Err(err);
            }
        };
        tui::feedback(&format!(
            "模型  {} / {} · {}",
            route.provider_id.as_deref().unwrap_or_default(),
            route.model,
            route.source
        ));
        Ok(())
    }

    async fn command(&mut self, line: &str) -> Result<bool> {
        let (name, args) = line[1..]
            .split_once(char::is_whitespace)
            .unwrap_or((&line[1..], ""));
        let name = commands::canonical(name);
        let args = args.trim();
        let guided_value;
        let args = if args.is_empty() && matches!(name, "rename" | "image" | "connect") {
            let choice = if name == "connect" {
                guided::connect()?
            } else {
                guided::argument(self, name)?
            };
            let Some(value) = choice else {
                return Ok(true);
            };
            guided_value = value;
            guided_value.as_str()
        } else {
            args
        };
        let store = &self.hub.store;
        match name {
            "quit" | "exit" => return Ok(false),
            "" | "help" | "?" => {
                for cmd in commands::ALL {
                    output!("  {:<15} {:<4} {}", cmd.name, cmd.alias, cmd.label);
                }
                if tui::active() {
                    tui::line(
                        "Ctrl+P 命令面板 · Ctrl+G 供应商 · Ctrl+O 模型 · Ctrl+T 会话 · Ctrl+N 新建",
                    );
                    tui::line(
                        "F2 供应商 · F3 模型 · F4 思考强度 · F5 技能多选 · 也可点击顶部的选项",
                    );
                    tui::line("PgUp / PgDn 或滚轮回看 · Ctrl+L 回到底部 · F1 快捷键 · Ctrl+D 退出");
                }
                output!(
                    "/new [标题] 或 /n 新建 · /clear 或 /c 清空上下文 · /resume 或 /r 恢复历史"
                );
                output!("↑↓ 历史或选择 · Ctrl+R 搜索输入 · @路径 Tab 补全 · Ctrl+J 换行 · Ctrl+C 取消 · Ctrl+D 退出");
                if tui::active() {
                    tui::line("运行中直接输入或粘贴，Enter 立即补充，Tab 排队。Esc 取消编辑，再按 Esc 停止任务。");
                    tui::line("↑↓ 选择排队消息，Enter 保存修改，Ctrl+D 撤回，Esc 放弃修改。");
                } else {
                    output!("执行中按 Tab 补充指令，Esc 停止。");
                }
                output!("用 // 开头发送以 / 开头的正文。");
            }
            "provider" => provider::configure(self, args)?,
            "effort" => guided::effort(self, args)?,
            "login" | "logout" | "whoami" | "connect" => {
                let cmd = match (name, args) {
                    ("login", "") => account::Command::login(),
                    ("logout", "") => account::Command::logout(),
                    _ => account::parse(
                        &std::iter::once(name)
                            .chain(args.split_whitespace())
                            .collect::<Vec<_>>(),
                    )?,
                };
                tui::account(account::execute(cmd, store.data_dir())).await?;
            }
            "memories" => {
                let id = self.current.as_ref().map(|c| c.id.as_str());
                for line in self.memories.command(store, id, &self.opts, args)? {
                    output!("  {line}");
                }
            }
            "status" => {
                status(&self.hub, &self.root, &self.opts)?;
                if let Some(c) = &self.current {
                    output!("  会话  {}", clean(&c.id));
                }
            }
            "new" | "clear" => {
                if name == "clear" {
                    ensure!(
                        args.is_empty(),
                        "/clear 不接受参数。指定新标题请用 /new 标题"
                    );
                    if !tui::active() && terminal::is_tty() {
                        use crossterm::{
                            cursor::MoveTo,
                            terminal::{Clear, ClearType},
                        };
                        crossterm::execute!(io::stderr(), Clear(ClearType::All), MoveTo(0, 0))?;
                    }
                }
                // Detach without mutating the saved thread. The next message
                // creates a conversation, so repeated resets leave no empty rows.
                tui::reset();
                self.current = None;
                self.memories = Default::default();
                self.opts.title = (!args.is_empty()).then(|| args.to_owned());
                self.opts.images.clear();
                tui::feedback(if name == "clear" {
                    "已清空当前会话 · 用 /resume 恢复历史"
                } else {
                    "已开始新会话"
                });
            }
            "sessions" => session::list(store, args, 20, false)?,
            "resume" => self.resume(args, false, true).await?,
            "fork" => {
                self.resume(&self.current_id()?.to_owned(), true, true)
                    .await?
            }
            "history" => session::history(store, self.current_id()?, 50)?,
            "rename" => {
                ensure!(!args.is_empty(), "用法 /rename 新标题");
                store.rename_conversation(self.current_id()?, args)?;
                session::publish(store, self.current_id()?, false);
                if let Some(c) = &mut self.current {
                    c.title = args.into();
                }
                output!("已更新标题");
            }
            "model" | "models" if args == "add" => provider::add(self)?,
            "model" | "models" if args.starts_with("add ") => {
                use clap::Parser;
                #[derive(Parser)]
                struct Config {
                    #[command(subcommand)]
                    command: profiles::Command,
                }
                let options = Config::try_parse_from(
                    ["worldbase", "models"]
                        .into_iter()
                        .chain(args.split_whitespace()),
                )?;
                profiles::execute(&self.hub, options.command).await?;
                self.opts.provider = None;
                self.opts.model = None;
            }
            "model" | "models" => self.model(args)?,
            "agent" => {
                let agents = store.list_agents()?;
                let id = if args.is_empty() {
                    let mut labels = vec!["默认".into()];
                    labels.extend(agents.iter().map(|a| format!("{} · {}", a.name, a.id)));
                    let Some(i) = terminal::choose("切换 Agent", &labels)? else {
                        return Ok(true);
                    };
                    if i == 0 {
                        None
                    } else {
                        Some(agents[i - 1].id.clone())
                    }
                } else if args == "default" {
                    None
                } else {
                    Some(
                        agents
                            .iter()
                            .find(|a| a.id == args)
                            .context("找不到 Agent")?
                            .id
                            .clone(),
                    )
                };
                self.opts.agent = id;
                self.opts.images.clear();
                tui::reset();
                self.current = None;
                self.memories = Default::default();
                output!("已切换 Agent，将开始新会话");
            }
            "skill" => {
                if args.is_empty() {
                    if !guided::skills(self)? {
                        return Ok(true);
                    }
                } else if args == "off" {
                    self.opts.skills.clear();
                } else {
                    ensure!(
                        self.hub.skills.get(args)?.is_some(),
                        "用法 /skill 名称，使用 /skills 查看列表"
                    );
                    if !self.opts.skills.iter().any(|s| s == args) {
                        self.opts.skills.push(args.into());
                    }
                }
                if self.opts.skills.is_empty() {
                    tui::feedback("已停用全部技能");
                } else {
                    tui::feedback(&format!("选中技能  {}", self.opts.skills.join(" · ")));
                }
            }
            "plan" => {
                self.opts.plan = match args {
                    "" => !self.opts.plan,
                    "on" => true,
                    "off" => false,
                    _ => bail!("用法 /plan [on|off]"),
                };
                output!(
                    "{}",
                    if self.opts.plan {
                        "计划模式 · 仅读取工作区。输入目标生成方案，确认后用 /plan off 退出。"
                    } else {
                        "已退出计划模式。可以输入执行指令，或用 /next 查看建议。"
                    }
                );
            }
            "permissions" => {
                let choice = if args.is_empty() {
                    let labels = [
                        "strict · 严格模式，需授权的操作由你确认".into(),
                        "review · 自动审批（推荐），规则和模型审核，必要时询问你".into(),
                        "full · 完全访问，直接执行本机命令，可修改项目外文件并联网".into(),
                    ];
                    let Some(i) = terminal::choose("授权方式", &labels)? else {
                        return Ok(true);
                    };
                    APPROVAL_MODES[i]
                } else {
                    args
                };
                ensure!(
                    !line.contains(['\n', '\r']) && APPROVAL_MODES.contains(&choice),
                    "请选择 strict、review 或 full"
                );
                self.opts.approval = Some(choice.into());
                output!("授权方式  {}", self.opts.mode_label());
            }
            "image" => {
                if args == "clear" {
                    self.opts.images.clear();
                } else {
                    ensure!(
                        self.opts.images.len() < 8,
                        "每轮最多附加 8 张图片。可用 /image clear 清除。"
                    );
                    let path = PathBuf::from(args);
                    image_part(&self.root, &path)?;
                    self.opts.images.push(path);
                }
                output!("下一轮将附加 {} 张图片", self.opts.images.len());
            }
            "diff" => {
                for arguments in [
                    &["status", "--short"][..],
                    &["diff", "--no-ext-diff", "--no-textconv", "HEAD", "--"][..],
                ] {
                    let mut command = tokio::process::Command::new("git");
                    command
                        .current_dir(&self.root)
                        .args([
                            "--no-optional-locks",
                            "--no-pager",
                            "-c",
                            "core.fsmonitor=false",
                        ])
                        .args(arguments);
                    let _sandbox = worldbase_exec::sandbox::confine(
                        &mut command,
                        &self.root,
                        worldbase_exec::sandbox::Profile::ReadOnly,
                    )?;
                    #[cfg(unix)]
                    command.process_group(0);
                    let child = command
                        .stdin(std::process::Stdio::null())
                        .stdout(std::process::Stdio::piped())
                        .stderr(std::process::Stdio::piped())
                        .kill_on_drop(true)
                        .spawn()?;
                    let _tree = worldbase_exec::sandbox::ProcessTree::new(child.id());
                    let output = child.wait_with_output().await?;
                    ensure!(
                        output.status.success(),
                        "{}",
                        clean(&String::from_utf8_lossy(&output.stderr))
                    );
                    let text = clean(&String::from_utf8_lossy(&output.stdout));
                    if tui::active() {
                        tui::line(&text);
                    } else {
                        print!("{text}");
                    }
                }
            }
            _ => ensure!(
                capabilities::slash(&self.hub, name, args, self.opts.desktop).await?,
                "未知命令，用 /help 查看，或用 // 开头发送正文"
            ),
        }
        Ok(true)
    }

    fn update_header(&self) -> bool {
        let selected = selection(&self.hub, &self.opts);
        if !tui::active() {
            return selected.is_ok();
        }
        let model = match &selected {
            Ok(s) => s.model.clone(),
            Err(e)
                if std::env::var_os("WORLDBASE_CONFIG").is_some()
                    || profiles::config_path(&self.hub).exists() =>
            {
                format!("配置未就绪  ·  {e}")
            }
            Err(_) => "尚未配置模型  ·  /provider 添加供应商".to_owned(),
        };
        let mut mode = self.opts.mode_label();
        if !self.opts.images.is_empty() {
            mode = format!("{} 张附图  ·  {}", self.opts.images.len(), mode);
        }
        let title = self
            .current
            .as_ref()
            .map(|c| c.title.as_str())
            .or(self.opts.title.as_deref())
            .unwrap_or("新会话");
        let folder = std::env::home_dir()
            .and_then(|path| path.canonicalize().ok())
            .and_then(|path| self.root.strip_prefix(path).ok())
            .map(|path| Path::new("~").join(path).display().to_string())
            .unwrap_or_else(|| self.root.display().to_string());
        tui::header(tui::Header {
            folder,
            model,
            mode,
            provider: selected
                .as_ref()
                .ok()
                .and_then(|s| s.provider_id.clone())
                .unwrap_or_default(),
            source: selected
                .as_ref()
                .map_or(String::new(), |s| s.source.to_owned()),
            ready: selected.is_ok(),
            title: compact(title, 26),
            plan: self.opts.plan,
            attached: !self.opts.images.is_empty(),
            effort: self.opts.effort.clone().unwrap_or_else(|| "自动".into()),
            skills: self.opts.skills.clone(),
        });
        selected.is_ok()
    }

    async fn handle_line(&mut self, text: &str) -> Result<bool> {
        if tui::active() {
            // Opening and cancelling a settings picker should not leave a
            // phantom user message or displace the welcome screen.
            let name = text.split_whitespace().next().unwrap_or_default();
            if !matches!(
                name,
                "/skill" | "/provider" | "/effort" | "/model" | "/m" | "/e"
            ) {
                tui::user(text);
            }
        } else {
            output!("{} {}", accent("›"), clean(text));
        }
        if text.starts_with('/') && !text.starts_with("//") {
            self.command(text).await
        } else {
            self.submit(if text.starts_with("//") {
                &text[1..]
            } else {
                text
            })
            .await
            .map(|_| true)
        }
    }

    async fn repl(&mut self) -> Result<()> {
        let mut editor = Editor::for_workspace(&self.root);
        let mut hint = format!(
            "  {} / 命令  ·  @路径 Tab 补全  ·  Ctrl+J 换行  ·  ↑ 历史  ·  Ctrl+D 退出",
            if self.opts.plan {
                "计划模式  · "
            } else {
                ""
            }
        );
        let mut cancel = false;
        loop {
            let ready = self.update_header();
            let context = commands::Context {
                ready,
                plan: self.opts.plan,
                session: self.current.is_some(),
            };
            let choices = context.list();
            if tui::active() && !cancel {
                hint.clear();
            }
            let line = match editor.read("› ", &hint, &choices)? {
                Input::Exit => break,
                Input::Cancel if cancel => break,
                Input::Cancel => {
                    cancel = true;
                    hint = "  再按一次 Ctrl+C 或 Esc 退出".into();
                    continue;
                }
                Input::Submit(line) => line,
            };
            cancel = false;
            let text = line.trim();
            if text.is_empty() {
                continue;
            }
            let text = if text == "/next" {
                match guided::next(context, !self.opts.images.is_empty())? {
                    Some(guided::Next::Command(command)) => command,
                    Some(guided::Next::Draft(draft)) => {
                        editor.suggest(draft);
                        continue;
                    }
                    None => continue,
                }
            } else {
                text
            };
            let result = self.handle_line(text).await;
            match result {
                Ok(false) => break,
                Err(error) if tui::active() => tui::error(&format!("{error:#}")),
                Err(error) => eprintln!("{} {}", accent("!"), clean(&format!("{error:#}"))),
                _ => {}
            }
            if tui::active() {
                continue;
            }
            let model = selection(&self.hub, &self.opts)
                .map_or_else(|_| "用 /model 设置模型".to_owned(), |s| s.model);
            hint = format!(
                "  {}  ·  {}  ·  / 命令  ·  Ctrl+J 换行  ·  Ctrl+D 退出",
                model,
                self.opts.mode_label()
            );
        }
        if tui::active() {
            return Ok(());
        }
        if let Some(c) = &self.current {
            eprintln!(
                "{}",
                dim(&format!("继续本次会话  worldbase resume {}", clean(&c.id)))
            );
        }
        Ok(())
    }
}

pub async fn start(
    mut args: Args,
    directory: &Path,
    exec: bool,
    resume: Option<String>,
) -> Result<()> {
    let force_tui = args.options.tui;
    ensure!(!force_tui || (!args.options.json && !args.options.no_tui && !exec && terminal::is_tty()),
        "全屏 TUI 需要交互式终端，不能与 --json、--no-tui 或 exec 一起使用。脚本请使用 worldbase exec");
    let mut input = args.message.take();
    let pipe = !io::stdin().is_terminal();
    if input.as_deref() == Some("-") || (input.is_none() && pipe) {
        ensure!(pipe, "请通过管道或重定向输入消息");
        let mut text = String::new();
        io::stdin().read_to_string(&mut text)?;
        if !text.trim().is_empty() {
            input = Some(text.trim_end().to_string());
        } else if resume.is_none() && !exec && input.is_none() {
            return Ok(());
        } else {
            bail!("标准输入为空")
        }
    }
    let interactive = input.is_none();
    ensure!(
        !interactive || !exec,
        "用法 worldbase exec \"任务\" 或通过管道输入"
    );
    ensure!(
        !interactive || !args.options.json,
        "--json 需要一条消息或管道输入"
    );
    let fullscreen = force_tui || (interactive && !args.options.no_tui && terminal::is_tty());
    let root = args.options.workspace.as_deref().unwrap_or(directory);
    let hub = crate::build_hub(root).await?;
    if args.options.desktop {
        crate::desktop::check(hub.store.data_dir())?;
    }
    let root = root.canonicalize()?;
    for path in &mut args.options.extra {
        *path = root
            .join(&*path)
            .canonicalize()
            .with_context(|| format!("找不到附加目录 {}", path.display()))?;
        ensure!(path.is_dir(), "附加工作区必须是目录");
    }
    let mut chat = Chat {
        hub,
        root,
        opts: args.options,
        current: None,
        memories: Default::default(),
    };
    if fullscreen {
        tui::run(async {
            chat.update_header();
            if let Some(id) = resume {
                chat.resume(&id, false, false).await?;
                if chat.current.is_none() {
                    return Ok(());
                }
                chat.update_header();
            }
            if let Some(text) = input {
                tui::user(&text);
                if let Err(e) = chat.submit(&text).await {
                    tui::error(&format!("{e:#}"));
                }
            }
            chat.repl().await
        })
        .await?;
        if let Some(c) = &chat.current {
            eprintln!(
                "{}",
                dim(&format!("继续本次会话  worldbase resume {}", clean(&c.id)))
            );
        }
        return Ok(());
    }
    if let Some(id) = resume {
        ensure!(
            !id.is_empty() || terminal::is_tty(),
            "请指定会话 ID 或 --last"
        );
        chat.resume(&id, false, interactive).await?;
        if chat.current.is_none() {
            return Ok(());
        }
    }
    if let Some(message) = input {
        return chat.submit(&message).await;
    }
    output!(
        "\n{}  {}   {}",
        accent("◈ WorldBase"),
        dim(env!("CARGO_PKG_VERSION")),
        dim(&compact(&chat.root.display().to_string(), 70))
    );
    output!(
        "  {}  ·  {}\n",
        account::summary(chat.hub.store.data_dir()),
        clean(&model_label(&chat.hub, &chat.opts))
    );
    chat.repl().await
}

#[cfg(test)]
mod memory_tests {
    use super::Options;

    #[test]
    fn history_requires_a_separate_explicit_grant() {
        let mut opts = Options::default();
        assert_eq!(opts.memory_grants(&[], false), (true, false));
        assert_eq!(opts.memory_grants(&[], true), (true, true));
        opts.no_memory_history = true;
        assert_eq!(opts.memory_grants(&[], true), (true, false));
        opts.no_memory_history = false;
        opts.memory = true;
        assert_eq!(opts.memory_grants(&[], true), (true, false));
        let mut outer = Options::default();
        outer.memory_history = true;
        opts.inherit(outer).unwrap();
        assert_eq!(opts.memory_grants(&[], false), (true, true));
        opts.memory = false;
        assert_eq!(
            opts.memory_grants(&["memory_search".into()], true),
            (true, false)
        );
        assert_eq!(
            opts.memory_grants(&["search_conversations".into()], false),
            (true, true)
        );
        opts.plan = true;
        assert_eq!(opts.memory_grants(&[], true), (false, false));
        opts.plan = false;
        assert!(opts
            .inherit(Options {
                no_memory: true,
                ..Default::default()
            })
            .is_err());
        assert_eq!(opts.memory_grants(&[], true), (false, false));
    }
}
