//! One catalog drives slash completion, short commands, help and the palette.
//! Only commands with a fixed vocabulary offer subcommands. Model names,
//! file paths and other user arguments are never rewritten by completion.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Command {
    pub name: &'static str,
    pub alias: &'static str,
    pub label: &'static str,
    pub hint: &'static str,
    pub plan_active: bool,
}

const fn cmd(
    name: &'static str,
    alias: &'static str,
    label: &'static str,
    hint: &'static str,
) -> Command {
    Command {
        name,
        alias,
        label,
        hint,
        plan_active: false,
    }
}

/// The order of the composer controls matches F2 through F5.
pub const QUICK: [&str; 4] = ["/provider", "/model", "/effort", "/skill"];

pub const ALL: &[Command] = &[
    cmd(
        "/model",
        "/m",
        "切换对话模型",
        "选择供应商和模型，按 Enter 切换。不会更改默认模型。",
    ),
    cmd(
        "/effort",
        "/e",
        "调整模型思考强度",
        "按 F4 选择档位，或用 /effort auto 跟随配置。",
    ),
    cmd(
        "/plan",
        "/p",
        "先制定计划，暂不修改文件",
        "开启只读模式后，输入你想解决的问题。",
    ),
    cmd(
        "/resume",
        "/r",
        "继续历史会话",
        "输入关键词筛选会话，或用 /resume last 继续当前目录的工作。",
    ),
    cmd(
        "/new",
        "/n",
        "开始新会话",
        "输入 /n 或按 Ctrl+N 新建，/new 标题可命名。历史会保留。",
    ),
    cmd(
        "/clear",
        "/c",
        "清空当前会话和上下文",
        "清空屏幕、上下文和待发附图，保留设置。用 /resume 恢复历史。",
    ),
    cmd(
        "/diff",
        "/d",
        "查看文件改动",
        "显示 Git 状态和差异，用 PgUp 和 PgDn 翻阅。",
    ),
    cmd(
        "/provider",
        "",
        "选择或配置模型供应商",
        "按 Enter 选供应商和模型，按 Tab 查看配置操作。",
    ),
    cmd(
        "/next",
        "/go",
        "查看下一步建议",
        "根据当前模型、会话和计划模式选择操作。",
    ),
    cmd(
        "/image",
        "/i",
        "给下一条消息附图",
        "输入图片路径，或用 @ 和 Tab 补全路径。",
    ),
    cmd(
        "/permissions",
        "",
        "调整工具授权方式",
        "选择严格模式、自动审批（推荐）或完全访问。按 Tab 查看三种方式。",
    ),
    cmd(
        "/agent",
        "",
        "切换智能体 Agent",
        "选择一个智能体，并为它开启新会话。",
    ),
    cmd(
        "/skill",
        "",
        "启用或关闭技能",
        "按 F5 选择技能，空格可多选，/skill off 关闭全部。",
    ),
    cmd(
        "/status",
        "/s",
        "查看工作区和当前配置",
        "查看账号、模型、工作目录、配置路径和工具权限。",
    ),
    cmd(
        "/help",
        "/h",
        "查看全部命令和快捷键",
        "输入 / 加关键词筛选，例如 /模型 或 /plan。",
    ),
    cmd(
        "/sessions",
        "",
        "搜索会话记录",
        "可在命令后输入关键词，例如 /sessions 登录。",
    ),
    cmd(
        "/fork",
        "",
        "创建会话分支",
        "复制当前会话的上下文，原会话会保留。",
    ),
    cmd(
        "/history",
        "",
        "查看本次对话",
        "显示最近 50 条记录，按 PgUp 翻阅。",
    ),
    cmd(
        "/rename",
        "",
        "重命名当前会话",
        "按 Enter 输入新标题，或直接输入 /rename 和标题。",
    ),
    cmd(
        "/skills",
        "",
        "查看技能列表",
        "输入关键词筛选，用 /skill 启用。",
    ),
    cmd(
        "/tools",
        "",
        "查看工具与权限",
        "按工具名筛选，例如 /tools workspace。",
    ),
    cmd(
        "/mcp",
        "",
        "查看 MCP 服务",
        "列出已配置的服务及其连接状态。",
    ),
    cmd(
        "/agents",
        "",
        "查看智能体列表",
        "用 /agent 选择智能体并开始新会话。",
    ),
    cmd("/rooms", "", "查看本地协作组", "用 /connect 查看在线群。"),
    cmd("/apps", "", "查看应用", "可在命令后输入名称筛选应用。"),
    cmd("/plugins", "", "查看插件", "可在命令后输入名称筛选插件。"),
    cmd(
        "/projects",
        "",
        "查看托管项目",
        "列出受管项目，当前工作目录保持不变。",
    ),
    cmd(
        "/memories",
        "",
        "查看或更改本会话记忆",
        "查看可用范围。用 on、read-only、off 选择读写、只读或关闭。",
    ),
    cmd(
        "/memory",
        "",
        "搜索长期记忆",
        "输入关键词，例如 /memory 编码习惯。",
    ),
    cmd("/tasks", "", "查看定时任务", "查看任务及状态，按名称筛选。"),
    cmd(
        "/docs",
        "",
        "查看文档",
        "输入文件名关键词筛选，例如 /docs 需求。",
    ),
    cmd("/studio", "", "搜索图库", "输入提示词或名称筛选已有作品。"),
    cmd(
        "/usage",
        "",
        "查看模型用量",
        "默认统计近 30 天，可输入 /usage 7 查看近一周。",
    ),
    cmd(
        "/capabilities",
        "",
        "查找可用能力",
        "输入关键词查询 RPC 和桌面工具，例如 /capabilities doc。",
    ),
    cmd(
        "/connect",
        "",
        "查看账号、设备与在线群",
        "选择查询项目。Connect 在线操作需要账号。",
    ),
    cmd(
        "/login",
        "",
        "登录 WorldBase Connect",
        "本机打开浏览器，SSH 自动显示链接。也可用 /login --headless。",
    ),
    cmd(
        "/whoami",
        "",
        "查看当前登录设备",
        "查看本机保存的账号与设备状态。",
    ),
    cmd(
        "/logout",
        "",
        "退出 Connect 账号",
        "确认后解绑设备并清理本地账号数据，共享目录的桌面端也会受影响。",
    ),
    cmd(
        "/exit",
        "/q",
        "退出终端",
        "会话自动保存，之后可以用 worldbase resume --last 继续。",
    ),
];

const SUB: &[Command] = &[
    cmd(
        "/provider add",
        "",
        "添加供应商",
        "填写 ID、协议、地址和模型名，再选择密钥或本机免密。",
    ),
    cmd(
        "/provider use",
        "",
        "设置默认模型",
        "选择要在之后的会话中使用的模型。",
    ),
    cmd(
        "/provider list",
        "",
        "查看供应商与模型",
        "查看可用模型和配置来源，不显示密钥。",
    ),
    cmd(
        "/provider init",
        "",
        "创建外部配置模板",
        "确认文件位置后创建 providers.json，不覆盖已有配置。",
    ),
    cmd(
        "/memories on",
        "",
        "允许读写记忆",
        "仅本会话生效，保留全局限制。",
    ),
    cmd(
        "/memories read-only",
        "",
        "只读记忆",
        "可使用已有记忆，不从本会话学习。",
    ),
    cmd(
        "/memories off",
        "",
        "关闭本会话记忆",
        "不读取或更新记忆，本地对话仍保留。",
    ),
    cmd(
        "/plan on",
        "",
        "开启只读规划",
        "下一条消息只分析和制定计划，不会修改文件。",
    ),
    cmd(
        "/plan off",
        "",
        "退出只读规划",
        "恢复原有授权方式，下一条消息可以要求执行计划。",
    ),
    cmd(
        "/permissions strict",
        "",
        "严格模式",
        "需要授权的工具由你决定是否允许。",
    ),
    cmd(
        "/permissions review",
        "",
        "自动审批（推荐）",
        "先按本地规则判断，必要时由模型审核或询问你。",
    ),
    cmd(
        "/permissions full",
        "",
        "完全访问",
        "以当前系统用户身份直接执行本机命令，无需逐项审批。可修改项目外文件并访问网络。",
    ),
    cmd(
        "/login status",
        "",
        "查看登录状态",
        "只读取本机保存的账号信息。",
    ),
    cmd(
        "/login --headless",
        "",
        "在其他设备确认登录",
        "在手机或其他电脑打开链接并确认，本终端会自动登录。",
    ),
    cmd(
        "/connect devices",
        "",
        "查看已登录设备",
        "从 Connect 获取设备列表。",
    ),
    cmd(
        "/connect groups",
        "",
        "查看在线群",
        "查询 Connect 在线群组。",
    ),
    cmd(
        "/connect requests",
        "",
        "查看待处理请求",
        "只查询待处理请求，不会自动批准。",
    ),
    cmd(
        "/connect usage",
        "",
        "查看账号用量",
        "查询 Connect 账号用量。",
    ),
    cmd(
        "/connect models",
        "",
        "查看账号模型目录",
        "本地对话模型请用 /model 选择。",
    ),
];

#[derive(Clone, Copy, Default)]
pub struct Context {
    pub ready: bool,
    pub plan: bool,
    pub session: bool,
}
impl Context {
    pub fn list(self) -> Vec<Command> {
        let mut commands = ALL.to_vec();
        for entry in &mut commands {
            match entry.name {
                "/plan" if self.plan => {
                    entry.plan_active = true;
                    entry.label = "退出只读计划模式";
                    entry.hint = "恢复原有授权方式，再输入执行指令。";
                }
                "/model" if !self.ready => {
                    entry.hint = "选择已有的模型。没有可用模型时会打开添加向导。"
                }
                _ => {}
            }
        }
        commands.sort_by_key(|c| match c.name {
            "/provider" if !self.ready => 0,
            "/plan" if self.plan => 1,
            "/diff" if self.session => 2,
            "/new" | "/clear" if self.session => 3,
            _ => 4,
        });
        commands
    }
}

// Only aliases of complete command tokens are expanded. Never rewrite text
// after the first token or //-escaped prompts.
pub fn canonical(name: &str) -> &str {
    ALL.iter()
        .find(|c| !c.alias.is_empty() && &c.alias[1..] == name)
        .map_or(name, |c| &c.name[1..])
}

pub struct Menu {
    pub items: Vec<Command>,
    pub hint: Option<&'static str>,
    pub sub: bool,
}
impl Menu {
    pub fn search(commands: &[Command], input: &str) -> Self {
        let mut menu = Self {
            items: vec![],
            hint: None,
            sub: false,
        };
        let Some(query) = input.strip_prefix('/') else {
            return menu;
        };
        if commands.is_empty() || query.starts_with('/') || query.contains('\n') {
            return menu;
        }
        let query = if query == "?" {
            "help".to_owned()
        } else {
            query.to_lowercase()
        };
        if let Some((head, arg)) = query.split_once(char::is_whitespace) {
            let head = canonical(head);
            let Some(parent) = commands.iter().find(|c| &c.name[1..] == head) else {
                return menu;
            };
            menu.hint = Some(parent.hint);
            let arg = arg.trim_start();
            menu.items = SUB
                .iter()
                .copied()
                .filter(|c| {
                    let Some(sub) = c
                        .name
                        .strip_prefix(parent.name)
                        .and_then(|s| s.strip_prefix(' '))
                    else {
                        return false;
                    };
                    sub.starts_with(arg) || (!arg.is_ascii() && c.label.contains(arg))
                })
                .collect();
            menu.sub = true;
            if parent.plan_active {
                menu.items.reverse();
            }
            return menu;
        }
        let rank = |c: &Command| {
            if query.is_empty()
                || c.name[1..] == query
                || c.alias.strip_prefix('/') == Some(query.as_str())
            {
                0
            } else if c.name[1..].starts_with(&query) {
                1
            } else if c.name[1..].contains(&query) || c.label.to_lowercase().contains(&query) {
                2
            } else {
                3
            }
        };
        menu.items = commands.iter().copied().filter(|c| rank(c) < 3).collect();
        menu.items.sort_by_key(rank);
        if menu.items.is_empty() {
            menu.hint = Some("没有匹配的命令。输入 / 重新选择，或用 // 发送以 / 开头的正文。");
        }
        menu
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn permissions_menu_only_exposes_the_three_public_modes() {
        let items = Menu::search(ALL, "/permissions ").items;
        assert_eq!(
            items.iter().map(|entry| entry.name).collect::<Vec<_>>(),
            [
                "/permissions strict",
                "/permissions review",
                "/permissions full"
            ]
        );
        assert!(items[1].label.contains("推荐"));
        assert!(items[2].hint.contains("项目外"));
    }

    #[test]
    fn aliases_and_exact_names_win_even_when_context_reorders_the_menu() {
        for context in [
            Context::default(),
            Context {
                ready: true,
                plan: true,
                session: true,
            },
        ] {
            let commands = context.list();
            for command in &commands {
                let full = Menu::search(&commands, command.name);
                assert_eq!(full.items[0].name, command.name);
                if !command.alias.is_empty() {
                    let short = Menu::search(&commands, command.alias);
                    assert_eq!(short.items[0].name, command.name);
                    assert_eq!(canonical(&command.alias[1..]), &command.name[1..]);
                }
            }
        }
    }

    #[test]
    fn session_shortcuts_win_over_prefixes_without_stealing_other_commands() {
        let commands = Context {
            ready: true,
            session: true,
            ..Context::default()
        }
        .list();
        for (query, expected) in [
            ("/c", "/clear"),
            ("/cl", "/clear"),
            ("/clear", "/clear"),
            ("/清空", "/clear"),
            ("/co", "/connect"),
            ("/memory", "/memory"),
            ("/memories", "/memories"),
            ("/memories re", "/memories read-only"),
            ("/ca", "/capabilities"),
            ("/n", "/new"),
            ("/nex", "/next"),
        ] {
            assert_eq!(
                Menu::search(&commands, query).items[0].name,
                expected,
                "{query}"
            );
        }
        for input in ["/n 工作计划", "/new /clear", "//clear", "/image clear"] {
            assert!(Menu::search(&commands, input).items.is_empty(), "{input}");
        }
    }

    #[test]
    fn search_keeps_free_form_arguments_and_escaped_prompts_verbatim() {
        let commands = Context::default().list();
        for text in [
            "//model",
            "hello /plan",
            "/rename /model",
            "/image v1.png",
            "/model work custom",
            "/p on\nnew line",
        ] {
            assert!(Menu::search(&commands, text).items.is_empty(), "{text}");
        }
        assert!(Menu::search(&commands, "/not-a-command").hint.is_some());
        assert_eq!(
            Menu::search(&commands, "/供应商").items[0].name,
            "/provider"
        );
        assert_eq!(Menu::search(&commands, "/PROV").items[0].name, "/provider");
        assert_eq!(
            Menu::search(&commands, "/provider 模板").items[0].name,
            "/provider init"
        );
    }

    #[test]
    fn the_first_suggestion_follows_the_active_task() {
        let mut context = Context::default();
        assert_eq!(
            Menu::search(&context.list(), "/").items[0].name,
            "/provider"
        );
        context.ready = true;
        assert_eq!(Menu::search(&context.list(), "/").items[0].name, "/model");
        context.session = true;
        assert_eq!(Menu::search(&context.list(), "/").items[0].name, "/diff");
        context.plan = true;
        assert_eq!(
            Menu::search(&context.list(), "/p ").items[0].name,
            "/plan off"
        );
        assert_eq!(
            Menu::search(&context.list(), "/p on").items[0].name,
            "/plan on"
        );
    }
}
