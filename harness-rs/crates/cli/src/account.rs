//! Connect uses the desktop certificate, browser handoff and account store.
//! Merely showing the prompt must not open a socket or replace a live relay.
mod actions;

use anyhow::{bail, ensure, Context, Result};
use clap::{Args, Parser, Subcommand};
use serde_json::{json, Value};
use std::{
    io::{self, BufRead, IsTerminal, Read, Write},
    path::Path,
    process::Stdio,
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use worldbase_online_groups::{connect::Connect, NoHost};

#[derive(Subcommand)]
pub enum Command {
    /// 登录或继续上次登录。SSH、无图形环境自动显示跨设备授权链接
    Login(Login),
    /// 查看本机保存的账号和设备，不访问网络
    #[command(visible_alias = "who-am-i")]
    Whoami {
        #[arg(long)]
        json: bool,
    },
    /// 解绑当前设备，并清除本机的账号凭证和该账号的群记录
    Logout {
        /// 无法连接服务时仅清除本机记录，需在其他设备上另行解绑
        #[arg(long)]
        local_only: bool,
        /// 跳过解绑和删除本机群记录的确认
        #[arg(long, short)]
        yes: bool,
    },
    /// 设备、账号与官方在线群
    Connect {
        #[command(subcommand)]
        action: Option<actions::Action>,
        /// 输出完整 JSON，重定向到管道时默认启用
        // A global argument also propagates to parent matches. Keep its id
        // separate from the top-level chat command's --json option.
        #[arg(long = "json", global = true, id = "connect_json")]
        json: bool,
    },
}

#[derive(Args, Default)]
pub struct Login {
    /// 查看本地登录状态
    #[arg(value_parser = ["status"], conflicts_with_all = ["name","region","pair_stdin","no_open","no_wait","cancel"])]
    status: Option<String>,
    /// 输出一次性链接，允许在其他电脑或手机登录，本终端自动完成
    #[arg(long, visible_alias = "headless", conflicts_with = "pair_stdin")]
    no_open: bool,
    /// 发起登录后返回，稍后执行 worldbase login 继续
    #[arg(long)]
    no_wait: bool,
    /// 从管道读取另一设备生成的配对码
    #[arg(long)]
    pair_stdin: bool,
    /// 撤销待确认的登录申请
    #[arg(long, conflicts_with_all = ["name","region","pair_stdin","no_open","no_wait"])]
    cancel: bool,
    /// 在账号设备列表中显示的名字
    #[arg(long)]
    name: Option<String>,
    /// 中继区域，默认 apac
    #[arg(long, value_parser = ["apac","wnam","enam","weur","eeur","oc","sam","afr","me"])]
    region: Option<String>,
}

/// Slash commands share the command-line parser. Never consume another
/// interactive prompt as a piped credential.
pub fn parse(args: &[&str]) -> Result<Command> {
    #[derive(Parser)]
    struct AccountParser {
        #[command(subcommand)]
        command: Command,
    }
    let command =
        AccountParser::try_parse_from(std::iter::once("worldbase").chain(args.iter().copied()))?
            .command;
    ensure!(
        !matches!(
            &command,
            Command::Login(Login {
                pair_stdin: true,
                ..
            }) | Command::Connect {
                action: Some(actions::Action::Join),
                ..
            }
        ),
        "请在命令行通过管道提供配对码或邀请码"
    );
    Ok(command)
}

impl Command {
    pub fn login() -> Self {
        Self::Login(Login::default())
    }

    pub fn logout() -> Self {
        Self::Logout {
            local_only: false,
            yes: false,
        }
    }
}

fn client(home: &Path) -> Connect {
    Connect::new(&home.join("online-groups"), Arc::new(NoHost), true)
}

fn display(text: &str) -> String {
    text.chars()
        .filter(|c| {
            !c.is_control()
                && !matches!(c,
                    '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}'
                )
        })
        .take(180)
        .collect()
}

fn label(binding: &Value) -> String {
    let name = |key: &str| display(binding[key]["name"].as_str().unwrap_or_default());
    format!("{} · {}", name("account"), name("device"))
}

fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64
}

fn describe(saved: &Value) -> String {
    if saved["accounts"][0].is_object() {
        label(&saved["accounts"][0])
    } else if let Some(expires) = saved["pending"]["expiresAt"].as_i64() {
        if expires <= now() {
            "登录申请已过期"
        } else {
            "登录待确认"
        }
        .into()
    } else {
        "未登录".into()
    }
}

pub fn summary(home: &Path) -> String {
    client(home)
        .saved_accounts()
        .map(|v| describe(&v))
        .unwrap_or_else(|_| "账号状态不可用".into())
}

fn print_status(saved: &Value, json: bool) -> Result<()> {
    if json {
        println!("{}", serde_json::to_string(saved)?);
    } else {
        println!("WorldBase · {}", describe(saved));
        if saved["accounts"][0].is_object() {
            println!(
                "账号 {}\n设备 {}",
                saved["accounts"][0]["account"]["id"]
                    .as_str()
                    .unwrap_or_default(),
                saved["accounts"][0]["device"]["id"]
                    .as_str()
                    .unwrap_or_default()
            );
        } else {
            if saved["pending"].is_object() {
                println!("撤销申请  worldbase login --cancel");
            }
            println!("登录      worldbase login");
        }
    }
    Ok(())
}

pub async fn execute(command: Command, home: &Path) -> Result<()> {
    let connect = client(home);
    let saved = connect.saved_accounts()?;
    match &command {
        Command::Whoami { json } => return print_status(&saved, *json),
        Command::Login(opts)
            if opts.status.is_some() || (!opts.cancel && saved["accounts"][0].is_object()) =>
        {
            return print_status(&saved, false);
        }
        Command::Logout { yes, local_only } if saved["accounts"][0].is_object() && !yes => {
            let action = if *local_only {
                "仅删除本机凭证，请在其他设备另行解绑"
            } else {
                "解绑当前设备"
            };
            confirm(&format!(
                "{}\n{action}，将删除此账号在本机的群记录。桌面端也会退出登录。",
                describe(&saved)
            ))?;
        }
        _ => {}
    }
    let result = run(command, &connect, &saved).await;
    connect.shutdown().await;
    result
}

async fn run(command: Command, client: &Connect, saved: &Value) -> Result<()> {
    let active = call(client, json!({"op":"accounts"})).await?;
    let binding = &active["accounts"][0];
    if let Command::Login(opts) = command {
        return login(client, &active, opts).await;
    }
    ensure!(
        binding.is_object(),
        "请先运行 worldbase login 登录 WorldBase"
    );
    ensure!(
        saved["accounts"][0]["device"]["id"] == binding["device"]["id"],
        "当前绑定已变更，请重新运行 worldbase whoami 确认"
    );
    let space = &binding["spaceId"];
    match command {
        Command::Logout { local_only, .. } => {
            call(
                client,
                json!({"op":"logout","spaceId":space,"localOnly":local_only}),
            )
            .await?;
            if local_only {
                println!("已清除本地账号，请在其他设备上另行解绑。");
            } else {
                println!("已退出 WorldBase 并解绑此设备。");
            }
        }
        Command::Connect { action, json } => {
            actions::execute(
                action.unwrap_or(actions::Action::Directory),
                client,
                space,
                json,
            )
            .await?
        }
        _ => unreachable!(),
    }
    Ok(())
}

async fn call(client: &Connect, payload: Value) -> Result<Value> {
    client
        .call(payload)
        .await
        .map_err(|err| anyhow::anyhow!("{}", display(&err.message)))
}

fn confirm(message: &str) -> Result<()> {
    ensure!(
        io::stdin().is_terminal() && io::stderr().is_terminal(),
        "请在交互终端确认此操作。"
    );
    eprint!("{message}\n确认继续？[y/N] ");
    io::stderr().flush()?;
    let mut answer = String::new();
    io::stdin().read_line(&mut answer)?;
    ensure!(
        matches!(answer.trim().to_ascii_lowercase().as_str(), "y" | "yes"),
        "已取消"
    );
    Ok(())
}

fn code_stdin() -> Result<String> {
    ensure!(
        !io::stdin().is_terminal(),
        "请通过管道提供配对码，避免写入终端历史。"
    );
    let mut line = String::new();
    io::stdin().lock().take(256).read_line(&mut line)?;
    ensure!(
        !line.trim().is_empty() && line.len() < 256,
        "未提供有效的配对码或邀请码。"
    );
    Ok(line.trim().to_owned())
}

fn normalized_code(value: &str) -> Result<String> {
    let code: String = value
        .chars()
        .filter(|c| !c.is_whitespace() && *c != '-')
        .collect();
    ensure!(
        value.len() <= 128 && code.len() == 20 && code.bytes().all(|c| c.is_ascii_hexdigit()),
        "请输入有效的 WorldBase 配对码或邀请码"
    );
    Ok(code.to_ascii_uppercase())
}

fn can_open_browser(tty: bool, needs_display: bool, has: impl Fn(&str) -> bool) -> bool {
    tty && !["SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY"]
        .iter()
        .any(|key| has(key))
        && (!needs_display || has("DISPLAY") || has("WAYLAND_DISPLAY"))
}

async fn open_browser(url: &str) -> bool {
    // Connect has already checked state and origin. Never auto-launch a
    // test origin or pass the one-time capability to a shell.
    if !url.starts_with("https://connect.worldbase.world/oauth/authorize?state=")
        || !can_open_browser(
            io::stderr().is_terminal(),
            cfg!(all(unix, not(target_os = "macos"))),
            |key| std::env::var_os(key).is_some_and(|v| !v.is_empty()),
        )
    {
        return false;
    }
    // Opening the fixed login origin is an explicit host action. Resolve
    // the OS handler independently of the current project and its PATH.
    let mut command = if cfg!(target_os = "macos") {
        tokio::process::Command::new("/usr/bin/open")
    } else if cfg!(windows) {
        let Some(system) = std::env::var_os("SystemRoot")
            .map(std::path::PathBuf::from)
            .filter(|p| p.is_absolute())
        else {
            return false;
        };
        let mut cmd = tokio::process::Command::new(system.join("System32/rundll32.exe"));
        cmd.current_dir(system.join("System32"));
        cmd.arg("url.dll,FileProtocolHandler");
        cmd
    } else {
        tokio::process::Command::new("/usr/bin/xdg-open")
    };
    let status = command
        .arg(url)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
    // Some xdg-open implementations wait for the browser window to close.
    matches!(tokio::time::timeout(Duration::from_secs(2), status).await, Ok(Ok(s)) if s.success())
}

async fn login(client: &Connect, active: &Value, opts: Login) -> Result<()> {
    let pending = &active["pending"];
    if opts.cancel {
        ensure!(pending.is_object(), "当前没有待确认的登录申请");
        call(client, json!({"op":"cancel","spaceId":pending["spaceId"]})).await?;
        println!("已撤销本次登录申请。");
        return Ok(());
    }
    ensure!(
        !active["accounts"][0].is_object(),
        "已登录，请执行 worldbase whoami 查看账号"
    );
    let mut status = if pending.is_object() {
        ensure!(
            !opts.pair_stdin,
            "已有登录申请，请执行 worldbase login 继续或 worldbase login --cancel 撤销"
        );
        pending.clone()
    } else {
        let mut request = json!({"op":"login", "name":opts.name.as_deref().unwrap_or("WorldBase CLI"),
            "region":opts.region.as_deref().unwrap_or("apac")});
        if opts.pair_stdin {
            request["op"] = json!("pair");
            request["code"] = json!(normalized_code(&code_stdin()?)?);
        }
        call(client, request).await?
    };
    if status["pending"] == true {
        eprintln!(
            "请核对此设备的安全码  {}",
            display(status["safetyCode"].as_str().unwrap_or(""))
        );
        if let Some(url) = status["loginUrl"].as_str() {
            // An opener can report success even if the browser cannot start.
            // Only the terminal that requested this login receives the URL.
            let opened = !opts.no_open && open_browser(url).await;
            let remaining = (status["expiresAt"].as_i64().unwrap_or(0) - now()).max(0);
            if opened {
                eprintln!("已请求打开本机浏览器。若未打开，也可用手机或其他电脑打开以下链接。");
            } else {
                eprintln!("请在自己的手机或电脑浏览器打开以下链接，无需与本机处于同一网络。");
            }
            eprintln!(
                "\n{url}\n\n链接仅供本人使用，约 {remaining} 秒内有效。请核对设备和安全码后授权。"
            );
            if !opts.no_wait {
                eprintln!("授权后本终端会自动登录，无需粘贴验证码或转发端口。");
            }
        } else if status["browserLogin"] == true {
            eprintln!("继续上次登录，请在原浏览器完成验证。若已关闭页面，请执行 worldbase login --cancel 后重新登录。");
        } else {
            eprintln!("请在已登录的设备确认配对。");
        }
        if opts.no_wait {
            eprintln!("确认后运行 worldbase login 继续。");
            return Ok(());
        }
        eprintln!("等待确认中，按 Ctrl+C 暂停，稍后可运行 worldbase login 继续。");
    }
    let mut delay = if pending.is_object() { 0 } else { 2 };
    let interrupted = tokio::signal::ctrl_c();
    tokio::pin!(interrupted);
    while status["pending"] == true {
        let remaining = status["expiresAt"].as_i64().unwrap_or(0) - now();
        // A final signed check may recover a completed binding after a
        // previous response was lost, even if the local marker is expired.
        if delay != 0 && remaining <= 0 {
            bail!("登录申请已过期，请先执行 worldbase login --cancel，再重新登录");
        }
        tokio::select! {
            _ = tokio::time::sleep(Duration::from_secs(delay.min(remaining.max(0) as u64))) => {},
            _ = &mut interrupted => bail!("已暂停登录。运行 worldbase login 继续，或使用 --cancel 撤销。"),
        }
        status = call(client, json!({"op":"finish","spaceId":status["spaceId"]}))
            .await
            .context("登录确认未完成。运行 worldbase login 继续或 worldbase login --cancel 撤销")?;
        delay = (delay + 2).min(10);
    }
    ensure!(
        status["account"].is_object(),
        "未能确认登录，请使用 worldbase whoami 查看状态"
    );
    println!(
        "已登录 WorldBase · {}\n使用 worldbase connect 查看设备和群组。聊天模型需单独配置。",
        label(&status)
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slash_commands_use_cli_validation_without_reading_credentials() {
        assert!(matches!(
            parse(&["login", "--no-open"]).unwrap(),
            Command::Login(Login { no_open: true, .. })
        ));
        assert!(parse(&["login", "--region", "invalid"]).is_err());
        assert!(matches!(
            parse(&["login", "--headless"]).unwrap(),
            Command::Login(Login { no_open: true, .. })
        ));
        assert!(parse(&["login", "--headless", "--cancel"]).is_err());
        assert!(parse(&["login", "--cancel", "--name", "sample"]).is_err());
        assert!(parse(&["login", "--pair-stdin"]).is_err());
        assert!(parse(&["connect", "join"]).is_err());
        assert!(parse(&["login", "status"]).is_ok());
        assert!(parse(&["logout"]).is_ok());
        assert!(parse(&["connect", "groups"]).is_ok());
        assert!(parse(&["connect", "rename", "Cosmic Mochi Otter"]).is_ok());
        assert!(parse(&["connect", "rename"]).is_err());
        assert!(parse(&["connect", "invite", "group", "--max-uses", "25"]).is_err());
    }

    #[test]
    fn browser_launch_requires_a_local_interactive_session() {
        for ssh in ["SSH_CONNECTION", "SSH_TTY", "SSH_CLIENT"] {
            assert!(!can_open_browser(true, false, |key| key == ssh));
            assert!(!can_open_browser(true, true, |key| key == ssh || key == "DISPLAY"));
        }
        assert!(!can_open_browser(false, false, |_| false));
        assert!(!can_open_browser(true, true, |_| false));
        assert!(can_open_browser(true, true, |key| key == "WAYLAND_DISPLAY"));
        assert!(can_open_browser(true, true, |key| key == "DISPLAY"));
        assert!(can_open_browser(true, false, |_| false));
    }

    #[tokio::test]
    async fn signed_out_is_local_and_does_not_start_an_enrollment() {
        let root = tempfile::tempdir().unwrap();
        assert_eq!(summary(root.path()), "未登录");
        execute(parse(&["whoami", "--json"]).unwrap(), root.path())
            .await
            .unwrap();
        assert!(execute(parse(&["connect", "groups"]).unwrap(), root.path())
            .await
            .is_err());
        assert!(execute(Command::logout(), root.path()).await.is_err());
        assert!(!root.path().join("online-groups").exists());
    }

    #[test]
    fn terminal_titles_strip_controls_and_ignore_unrelated_fields() {
        let saved = json!({"accounts":[{"account":{"name":"A\n\u{1b}lice"},"device":{"name":"Work\u{202e}","token":"not-a-name"}}]});
        assert_eq!(describe(&saved), "Alice · Work");
        assert_eq!(
            describe(&json!({"pending":{"expiresAt":now()+60}})),
            "登录待确认"
        );
    }
}
