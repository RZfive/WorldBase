//! Terminal views of the same resource catalogs and RPC methods used by Electron.
//! Opening a catalog must not start a scheduler, network listener or MCP process.

use crate::terminal::{clean, compact};
use crate::tui::output;
use anyhow::{bail, ensure, Context, Result};
use clap::{Args, Subcommand};
use serde_json::{json, Value};
use std::{io::IsTerminal, path::Path, sync::Arc};
use worldbase_core::Hub;
use worldbase_protocol::method::*;

mod rpc;
#[cfg(test)]
mod tests;
mod traces;
use rpc::{call, local_params};

#[derive(Args, Default)]
pub struct List {
    /// 按名称、ID 或简介筛选
    filter: Option<String>,
    /// 输出 JSON
    #[arg(long)]
    json: bool,
}

#[derive(Subcommand)]
pub enum Command {
    /// 查询 Harness 方法、常驻服务与需 Electron 宿主的工具
    #[command(visible_alias = "methods")]
    Capabilities(List),
    /// 查看交互模式的工具、权限策略和用途
    Tools {
        #[command(flatten)]
        list: List,
        /// 查看连接桌面宿主后的工具清单，不发起连接
        #[arg(long)]
        desktop: bool,
    },
    /// 查看全局技能和项目技能
    Skills(List),
    /// 查看 MCP 服务，默认不发起连接
    Mcp {
        #[command(flatten)]
        list: List,
        /// 连接并重新发现已启用的服务
        #[arg(long)]
        refresh: bool,
    },
    /// 查找长期记忆，或用 organize 预览与整理常用执行链路
    #[command(disable_help_subcommand = true)]
    Memory {
        /// 记忆关键词。查找 organize 本身可用 memory -- organize
        filter: Option<String>,
        /// 输出 JSON
        // Distinct ID so clap does not set the outer chat's --json flag.
        #[arg(long = "json", id = "memory_json", global = true)]
        json: bool,
        #[command(subcommand)]
        command: Option<traces::Command>,
    },
    /// 查看或立即运行已保存的定时任务
    Tasks {
        #[command(flatten)]
        list: List,
        /// 按任务保存的模型、技能、MCP 和授权策略执行
        #[arg(long, value_name = "ID", conflicts_with = "filter")]
        run: Option<String>,
    },
    /// 查看已保存的 Agent
    Agents(List),
    /// 查看 Agent 协作组
    Rooms(List),
    /// 查看本地插件
    Plugins(List),
    /// 查看当前可用的应用与能力
    Apps(List),
    /// 浏览工作区文档
    Docs {
        #[command(flatten)]
        list: List,
        /// 先导入一份文档，再显示其记录
        #[arg(long, value_name = "PATH", conflicts_with = "filter")]
        import: Option<String>,
    },
    /// 搜索图库或生成图片
    Studio {
        #[command(flatten)]
        list: List,
        /// 使用已配置的图片模型，生成后输出文件路径
        #[arg(long, value_name = "PROMPT", conflicts_with = "filter")]
        generate: Option<String>,
    },
    /// 查看用量和费用，默认最近 30 天，传 0 查询全部
    Usage {
        #[arg(default_value_t = 30)]
        days: u32,
        #[arg(long)]
        json: bool,
    },
    /// 执行一次 Harness 调用，输出经过脱敏的 JSON
    #[command(after_help = r#"示例
  worldbase capabilities doc
  worldbase rpc doc.import '{"path":"report.pdf"}'
  worldbase rpc memory.save '{"title":"构建","summary":"使用 pnpm build"}'
  worldbase rpc tool.list
  worldbase rpc mcp.reload - < servers.json

写操作立即生效。敏感参数请用 - 从标准输入读取。需要交互授权时请使用对话模式。"#)]
    Rpc {
        /// 通过 worldbase capabilities 查找方法
        method: String,
        /// JSON 对象，或 - 从标准输入读取
        #[arg(default_value = "{}")]
        params: String,
    },
    /// 以标准输入输出运行桌面端 JSON-RPC 服务，仅供受信任的客户端使用
    #[command(
        after_help = "每行一个 JSON-RPC 消息，原始响应可能包含凭据。需持续保持标准输入连接并处理事件、授权与宿主请求。"
    )]
    AppServer {
        /// 同时启动定时任务与项目网关维护，避免与同一数据目录的桌面端重复运行
        #[arg(long)]
        background: bool,
    },
}

// The desktop settings file may have disabled or deleted a server since the
// last mcp.reload. Never revive it from the SQLite mirror on a read error.
fn desktop_servers(home: &Path) -> Result<Option<Value>> {
    let file = match std::fs::File::open(home.join("settings.json")) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
    };
    let mut settings: Value = serde_json::from_reader(std::io::BufReader::new(file))?;
    let Some(raw) = settings.get_mut("mcpServers") else {
        return Ok(None);
    };
    let Value::Array(mut servers) = raw.take() else {
        bail!("mcpServers 必须是数组")
    };
    for server in &mut servers {
        if server["cwd"] == "" {
            server["cwd"] = Value::Null;
        }
    }
    Ok(Some(Value::Array(servers)))
}

/// McpServerConfig understands both Electron's id/command/url format and the
/// normalized Harness mirror. Register lazily without writing them back.
pub async fn restore_mcp(hub: &Arc<Hub>) -> Result<()> {
    let servers = match desktop_servers(hub.store.data_dir()) {
        Ok(None) => hub.store.get_setting("mcpServers")?,
        Ok(some) => some,
        Err(_) => {
            eprintln!("无法读取 settings.json，MCP 已暂时停用。");
            return Ok(());
        }
    };
    if let Some(value) = servers {
        match serde_json::from_value(value) {
            Ok(servers) => hub.mcp.configure(servers).await,
            Err(_) => eprintln!(
                "无法解析已保存的 MCP 配置，请在设置中检查或通过 rpc mcp.reload 重新配置。"
            ),
        }
    }
    Ok(())
}

pub async fn execute(command: Command, directory: &Path) -> Result<()> {
    use Command::*;
    // Opening the Hub also runs database migrations. Previews and history
    // must work against the selected profile without creating or upgrading it.
    if let Memory {
        command: Some(action),
        filter,
        json,
    } = command
    {
        ensure!(filter.is_none(), "不能同时指定记忆关键词和整理操作");
        return traces::execute(action, json);
    }
    let hub = &crate::build_hub(directory).await?;
    let (method, list) = match command {
        AppServer { background } => {
            if background {
                hub.start_background();
            }
            return worldbase_app_server::run_stdio(
                hub.clone(),
                worldbase_protocol::types::Capabilities::desktop(),
            )
            .await;
        }
        Rpc { method, params } => {
            let params = if params == "-" {
                ensure!(
                    !std::io::stdin().is_terminal(),
                    "请通过管道或重定向输入 JSON"
                );
                serde_json::from_reader(std::io::stdin().lock())
            } else {
                serde_json::from_str(&params)
            }
            .context("无法解析 RPC 的 JSON 参数")?;
            let response = call(hub, &method, local_params(&method, params, directory)?).await?;
            output!("{}", serde_json::to_string_pretty(&response)?);
            return Ok(());
        }
        Capabilities(list) => return methods(hub, &list),
        Tools { list, desktop } => return catalog(hub, TOOL_LIST, &list, desktop).await,
        Skills(list) => (SKILL_LIST, list),
        Mcp { list, refresh } => (if refresh { MCP_REFRESH } else { MCP_STATUS }, list),
        Memory { filter, json, .. } => (MEMORY_LIST, List { filter, json }),
        Tasks { list, run } => {
            if let Some(id) = run {
                let value = call(hub, SCHEDULE_RUN, json!({"id": id})).await?;
                if list.json {
                    output!("{value}");
                } else {
                    let report = &value["report"];
                    let output = report["outputText"].as_str().unwrap_or_default().trim();
                    let summary = report["resultText"].as_str().unwrap_or_default().trim();
                    if !output.is_empty() {
                        output!("{}", clean(output));
                    }
                    if !summary.is_empty() && !output.ends_with(summary) {
                        output!("{}", clean(summary));
                    } else if output.is_empty() {
                        output!("执行完成");
                    }
                }
                return Ok(());
            }
            (SCHEDULE_LIST, list)
        }
        Agents(list) => (AGENT_LIST, list),
        Rooms(list) => (AGENT_GROUP_LIST, list),
        Plugins(list) => (PLUGIN_LIST, list),
        Apps(list) => (APPLICATION_LIST, list),
        Docs { mut list, import } => {
            if let Some(path) = import {
                let params = local_params(DOC_IMPORT, json!({"path": path}), directory)?;
                let result = call(hub, DOC_IMPORT, params).await?;
                list.filter = Some(
                    result["artifact"]["id"]
                        .as_str()
                        .context("导入结果缺少文档 ID")?
                        .into(),
                );
            }
            (DOC_LIST, list)
        }
        Studio { list, generate } => {
            if let Some(prompt) = generate {
                ensure!(!prompt.trim().is_empty(), "请输入图片描述");
                let value = call(hub, STUDIO_GENERATE, json!({"prompt": prompt})).await?;
                if list.json {
                    output!("{value}");
                } else {
                    for image in value["images"].as_array().context("缺少图片记录")? {
                        let file = image["file"].as_str().context("缺少图片文件名")?;
                        let path = hub.store.data_dir().join("image-library").join(file);
                        output!("{}", clean(&path.to_string_lossy()));
                    }
                }
                return Ok(());
            }
            (STUDIO_LIST, list)
        }
        Usage { days, json } => return usage(hub, days, json).await,
    };
    catalog(hub, method, &list, false).await
}

/// Slash commands are read-only. In particular arbitrary pasted JSON must
/// never be interpreted as an RPC operation by the interactive composer.
pub async fn slash(hub: &Arc<Hub>, name: &str, args: &str, desktop: bool) -> Result<bool> {
    let args = args.trim();
    let list = List {
        filter: (!args.is_empty()).then(|| args.to_owned()),
        json: false,
    };
    let method = match name.trim_start_matches('/') {
        "capabilities" | "methods" => {
            methods(hub, &list)?;
            return Ok(true);
        }
        "usage" => {
            let days = if args.is_empty() {
                30
            } else {
                args.parse().context("用法 /usage [天数]")?
            };
            usage(hub, days, false).await?;
            return Ok(true);
        }
        "tools" => TOOL_LIST,
        "skills" => SKILL_LIST,
        "mcp" => MCP_STATUS,
        "memory" => MEMORY_LIST,
        "tasks" => SCHEDULE_LIST,
        "agents" => AGENT_LIST,
        "rooms" => AGENT_GROUP_LIST,
        "plugins" => PLUGIN_LIST,
        "apps" => APPLICATION_LIST,
        "docs" => DOC_LIST,
        "studio" => STUDIO_LIST,
        "projects" => PROJECT_LIST,
        _ => return Ok(false),
    };
    catalog(hub, method, &list, desktop).await?;
    Ok(true)
}

async fn usage(hub: &Arc<Hub>, days: u32, as_json: bool) -> Result<()> {
    let data = call(hub, USAGE_SUMMARY, json!({"days": days})).await?;
    if as_json {
        output!("{data}");
    } else {
        let label = if days == 0 {
            "全部".to_owned()
        } else {
            format!("近 {days} 天")
        };
        output!(
            "{label}  ·  输入 {}  ·  输出 {}  ·  费用 {:.6}",
            data["totalInputTokens"],
            data["totalOutputTokens"],
            data["totalCost"].as_f64().unwrap_or_default()
        );
        for row in data["byModel"].as_array().context("缺少模型用量")? {
            output!(
                "  {}  ·  {} in  ·  {} out",
                cell(&row["model"]),
                row["inputTokens"],
                row["outputTokens"]
            );
        }
    }
    Ok(())
}

fn cell(value: &Value) -> String {
    match value {
        Value::String(text) => clean(&text.split_whitespace().collect::<Vec<_>>().join(" ")),
        Value::Bool(true) => "已启用".into(),
        Value::Bool(false) => "已停用".into(),
        Value::Number(value) => value.to_string(),
        _ => String::new(),
    }
}

async fn catalog(hub: &Arc<Hub>, method: &str, list: &List, desktop: bool) -> Result<()> {
    let (key, fields): (&str, &[&str]) = match method {
        TOOL_LIST => ("tools", &["name", "permission", "description"]),
        SKILL_LIST => ("skills", &["name", "description"]),
        MCP_STATUS | MCP_REFRESH => (
            "servers",
            &["id", "name", "transport", "enabled", "status", "error"],
        ),
        MEMORY_LIST => ("entries", &["id", "title", "summary"]),
        SCHEDULE_LIST => (
            "schedules",
            &["id", "name", "enabled", "cron", "toolPolicy"],
        ),
        AGENT_LIST => ("agents", &["id", "name", "description"]),
        AGENT_GROUP_LIST => ("groups", &["id", "name", "description"]),
        PLUGIN_LIST => ("plugins", &["id", "name", "enabled", "description"]),
        APPLICATION_LIST => ("applications", &["appId", "name", "description"]),
        DOC_LIST => ("documents", &["id", "fileName", "fileType"]),
        STUDIO_LIST => ("images", &["id", "model", "prompt"]),
        PROJECT_LIST => ("projects", &["id", "name", "type"]),
        _ => bail!("未知目录"),
    };
    let filter = list.filter.as_deref().unwrap_or_default().trim();
    let filter = if matches!(filter, "list" | "ls") {
        ""
    } else {
        filter
    };
    let params = match method {
        MEMORY_LIST if !filter.is_empty() => json!({"query": filter}),
        STUDIO_LIST if !filter.is_empty() => json!({"search": filter}),
        APPLICATION_LIST => json!({"availableOnly": true}),
        _ => json!({}),
    };
    let mut data = if desktop && method == TOOL_LIST {
        rpc::desktop_tools(hub).await?
    } else {
        call(hub, method, params).await?
    };
    let rows = data[key].as_array_mut().context("无法读取目录")?;
    if method == SCHEDULE_LIST {
        rows.retain(|row| row["hidden"] != true);
    } else if method == APPLICATION_LIST {
        // The file picker, native notifications and open-external host app
        // are not exposed by the terminal's narrow Electron callback bridge.
        rows.retain(|row| row["runtimeKind"] != "electron_host");
    }
    if !matches!(method, MEMORY_LIST | STUDIO_LIST) && !filter.is_empty() {
        let query = filter.to_lowercase();
        rows.retain(|row| {
            fields
                .iter()
                .any(|field| cell(&row[field]).to_lowercase().contains(&query))
        });
    }
    if list.json {
        output!("{}", Value::Array(std::mem::take(rows)));
    } else if rows.is_empty() {
        output!("暂无匹配项  ·  {method}");
    } else {
        output!("{method}  ·  {} 项", rows.len());
        for row in rows {
            let fields = fields
                .iter()
                .map(|field| cell(&row[field]))
                .filter(|s| !s.is_empty())
                .map(|s| compact(&s, 90))
                .collect::<Vec<_>>();
            output!("  {}", fields.join("  ·  "));
        }
    }
    Ok(())
}

// Methods which start listeners, require a live stream or keep in-memory
// state need a client that can stay connected. Returning the initial
// acknowledgement and terminating the process would silently drop the work.
fn needs_session(method: &str) -> bool {
    method.starts_with("chat.")
        || method.starts_with("group.")
        || method.starts_with("lan.")
        || method.starts_with("onlineGroups.")
        || matches!(
            method,
            INITIALIZE
                | SHUTDOWN
                | HOST_RESPOND
                | APPLICATION_ACTIVATE
                | APPLICATION_INVOKE
                | APPLICATION_HOST_STATE_CHANGED
                | DOC_OPEN_ORIGINAL
                | MEMORY_COMPACT_WITH_MODEL
                | MEMORY_COMPACT_STATUS
                | MEMORY_CONFIGURE_EMBEDDING
                | PROJECT_DEV_START
                | PROJECT_DEV_STOP
                | PROJECT_GATEWAY_START_ALL
                | PROJECT_GATEWAY_STOP_ALL
                | PROJECT_PROCESS_RESTART
                | MCP_DISCONNECT
                | REDACTIONS_REVEAL
        )
}

fn methods(hub: &Arc<Hub>, list: &List) -> Result<()> {
    let query = list.filter.as_deref().unwrap_or_default().to_lowercase();
    let (mut server, mut rpc): (Vec<_>, Vec<_>) = ALL_METHODS
        .iter()
        .copied()
        .filter(|name| name.to_lowercase().contains(&query))
        .partition(|name| needs_session(name));
    rpc.sort_unstable();
    server.sort_unstable();
    let cli = hub.tools_for(&crate::cli_capabilities(true));
    let host = crate::desktop::capabilities(true);
    let mut extra: Vec<_> = hub
        .tools_for(&host)
        .iter()
        .filter(|tool| {
            tool.name().to_lowercase().contains(&query)
                && !cli.iter().any(|local| local.name() == tool.name())
        })
        .map(|tool| tool.name().to_owned())
        .collect();
    extra.sort_unstable();
    if list.json {
        output!(
            "{}",
            json!({"rpc": rpc, "appServer": server, "electronOnlyTools": extra})
        );
    } else {
        output!("worldbase rpc <方法> [JSON|-]  ·  worldbase tools 查看对话工具");
        if rpc.is_empty() && server.is_empty() && extra.is_empty() {
            output!("没有匹配的方法。对话工具可用 worldbase tools [关键词] 查询。");
        }
        let width = crossterm::terminal::size().map_or(90, |size| usize::from(size.0));
        for (title, rows) in [
            ("单次调用", rpc),
            ("需要常驻客户端或宿主 · worldbase app-server", server),
            (
                "需桌面宿主 · 桌面端加 --cli-host，终端运行 worldbase --desktop",
                extra.iter().map(String::as_str).collect(),
            ),
        ] {
            if rows.is_empty() {
                continue;
            }
            output!("\n{title}  ·  {}", rows.len());
            // Method and tool identifiers are ASCII. Break at namespace
            // boundaries and keep each identifier copyable on narrow screens.
            let mut line = String::new();
            let mut group = "";
            for name in rows {
                let domain = name.split_once('.').map_or("", |(domain, _)| domain);
                if !line.is_empty() && (domain != group || line.len() + name.len() + 2 > width) {
                    output!("{line}");
                    line.clear();
                }
                line.push_str("  ");
                line.push_str(name);
                group = domain;
            }
            output!("{line}");
        }
    }
    Ok(())
}
