//! Keep the wizard's draft separate from both the conversation and disk.
//! The shared profiles layer owns credential input, validation and writes.
use super::{model_label, selection, Chat};
use crate::{
    profiles,
    terminal::{self, clean, Editor, Input},
    tui::line,
};
use anyhow::{bail, ensure, Result};

fn choose(title: &str, items: &[&str]) -> Result<Option<usize>> {
    terminal::choose(
        title,
        &items.iter().map(|s| s.to_string()).collect::<Vec<_>>(),
    )
}

fn current(chat: &Chat) {
    line(&format!(
        "当前会话  {}",
        clean(&model_label(&chat.hub, &chat.opts))
    ));
}

fn local_path(chat: &Chat) {
    let file = chat.hub.store.data_dir().join("cli-models.json");
    line(&format!(
        "终端配置仅保存在本机  {}",
        clean(&file.to_string_lossy())
    ));
}

fn select(chat: &mut Chat, provider: Option<String>, model: Option<String>) {
    // Keep the chosen Agent. An explicit selection also overrides a model
    // pinned by that Agent, just as /model does for this conversation.
    chat.opts.provider = provider;
    chat.opts.model = model;
    line("已更新终端默认模型。");
    current(chat);
}

fn use_default(chat: &mut Chat) -> Result<()> {
    let providers = profiles::choices(&chat.hub)?;
    let rows = models(&providers);
    if rows.is_empty() {
        line("尚无可用的对话模型。可用 /provider add 添加，或用 /provider init 创建配置模板。");
        return Ok(());
    }
    let mut items: Vec<_> = rows
        .iter()
        .map(|(id, model)| clean(&format!("{model}  ·  {id}")))
        .collect();
    items.push("自动选择  ·  跟随配置文件或桌面端".into());
    local_path(chat);
    let Some(index) = terminal::Picker::new("设为终端默认模型", &items)
        .current(Some(0))
        .pick()?
    else {
        return Ok(());
    };
    if let Some((id, model)) = rows.get(index) {
        profiles::set_default(&chat.hub, id, Some(model))?;
        select(chat, Some(id.to_string()), Some(model.to_string()));
    } else {
        profiles::set_default(&chat.hub, "auto", None)?;
        select(chat, None, None);
    }
    Ok(())
}

fn template(chat: &Chat) -> Result<()> {
    let path = std::path::absolute(profiles::config_path(&chat.hub))?;
    line(&format!("外部模型配置  {}", clean(&path.to_string_lossy())));
    line("可用 WORLDBASE_CONFIG 指定其他文件。");
    match std::fs::symlink_metadata(&path) {
        Ok(_) => {
            line("路径已存在，保留原文件。修改后用 /provider use 选择模型。");
            return Ok(());
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(e.into()),
    }
    line("模板仅写入本机，默认选择本地模型，包含从环境变量读取密钥的网关示例。");
    if choose("创建外部配置模板？", &["创建模板", "取消"])? == Some(0) {
        profiles::init(&chat.hub)?;
        line("模板已创建。填入服务地址和模型名后用 /provider use 选择模型。");
    }
    Ok(())
}

enum Step {
    Id,
    Protocol,
    Endpoint,
    Model,
    Confirm,
}

// A separate editor has no prompt history or workspace completion. In
// particular the next normal chat prompt never recalls a setup field.
fn field(label: &str, hint: &str, check: impl Fn(&str) -> Result<()>) -> Result<Input> {
    loop {
        let value = match Editor::default().read(label, hint, &[])? {
            Input::Submit(value) => value.trim().to_owned(),
            other => return Ok(other),
        };
        if value == "/back" {
            return Ok(Input::Submit(value));
        }
        if value.contains(char::is_control) || value != clean(&value) {
            line("请输入单行文本，不含控制字符。");
        } else if let Err(error) = check(&value) {
            line(&clean(&error.to_string()));
        } else {
            return Ok(Input::Submit(value));
        }
    }
}

pub(super) fn add(chat: &mut Chat) -> Result<()> {
    let (mut id, mut model, mut endpoint) = (String::new(), String::new(), String::new());
    let mut protocol = "openai-chat";
    let mut step = Step::Id;
    line("添加对话模型  ·  无需登录 WorldBase  ·  /back 上一步  ·  Esc 取消");
    loop {
        step = match step {
            Step::Id => {
                let Input::Submit(value) = field(
                    "1/5 供应商 ID › ",
                    "例如 my-api，可用字母、数字、-、_ 和 .",
                    profiles::validate_id,
                )?
                else {
                    return Ok(());
                };
                if value == "/back" {
                    return Ok(());
                }
                id = value;
                Step::Protocol
            }
            Step::Protocol => {
                protocol = match choose(
                    "2/5 接口协议",
                    &[
                        "OpenAI Chat Completions  ·  兼容网关、Ollama 等本地服务",
                        "OpenAI Responses",
                        "Anthropic Messages",
                        "返回修改供应商 ID",
                    ],
                )? {
                    Some(0) => "openai-chat",
                    Some(1) => "openai-responses",
                    Some(2) => "anthropic",
                    Some(_) => {
                        step = Step::Id;
                        continue;
                    }
                    None => return Ok(()),
                };
                Step::Endpoint
            }
            Step::Endpoint => {
                let hint = match protocol {
                    "openai-chat" => "留空使用 OpenAI 官方服务。本地示例 http://127.0.0.1:11434/v1",
                    "openai-responses" => "留空使用 OpenAI 官方服务，或输入兼容服务的基础地址",
                    _ => "留空使用 Anthropic 官方服务，或输入兼容服务的基础地址",
                };
                let Input::Submit(value) = field("3/5 API 地址 › ", hint, |v| {
                    profiles::validate_endpoint(protocol, v, false)
                })?
                else {
                    return Ok(());
                };
                if value == "/back" {
                    Step::Protocol
                } else {
                    endpoint = value;
                    Step::Model
                }
            }
            Step::Model => {
                let Input::Submit(value) = field(
                    "4/5 模型名 › ",
                    "填写服务端的完整模型 ID，区分大小写",
                    |s| {
                        ensure!(!s.is_empty(), "请输入模型名。");
                        Ok(())
                    },
                )?
                else {
                    return Ok(());
                };
                if value == "/back" {
                    Step::Endpoint
                } else {
                    model = value;
                    Step::Confirm
                }
            }
            Step::Confirm => {
                let address = match (endpoint.is_empty(), protocol) {
                    (true, "anthropic") => worldbase_providers::anthropic::DEFAULT_BASE_URL,
                    (true, _) => worldbase_providers::openai::DEFAULT_BASE_URL,
                    (false, _) => &endpoint,
                };
                let origin = reqwest::Url::parse(address)?.origin().ascii_serialization();
                line(&format!(
                    "{} / {}  ·  {}  ·  {}",
                    id, model, protocol, origin
                ));
                local_path(chat);
                line("如需 API 密钥，下一步隐藏输入。密钥会以明文保存在上述文件中。");
                let local = profiles::validate_endpoint(protocol, &endpoint, true).is_ok();
                if !local && origin.starts_with("http://") {
                    line("此服务使用未加密的 HTTP。建议返回修改为 HTTPS 地址后再输入密钥。");
                }
                let mut options = vec!["输入 API 密钥并保存"];
                if local {
                    options.push("本地服务免密保存");
                }
                options.push("返回修改模型名");
                let no_key = match choose("5/5 保存并设为默认", &options)? {
                    Some(0) => false,
                    Some(1) if local => true,
                    Some(_) => {
                        step = Step::Model;
                        continue;
                    }
                    None => return Ok(()),
                };
                profiles::add_interactive(
                    &chat.hub,
                    id.clone(),
                    model.clone(),
                    protocol.into(),
                    endpoint,
                    no_key,
                )?;
                select(chat, Some(id), Some(model));
                return Ok(());
            }
        };
    }
}

fn models(providers: &[profiles::ProviderChoice]) -> Vec<(&str, &str)> {
    providers
        .iter()
        .flat_map(|p| p.models.iter().map(|m| (p.id.as_str(), m.as_str())))
        .collect()
}

/// Stage both choices before changing the route. Esc in either list leaves
/// the conversation, Agent binding and on-disk defaults untouched.
pub(super) fn pick_model(
    chat: &mut Chat,
    providers: &[profiles::ProviderChoice],
    all: bool,
) -> Result<()> {
    let rows = models(providers);
    if rows.is_empty() {
        if crate::tui::active() {
            return add(chat);
        }
        line(&profiles::list(&chat.hub)?);
        line("终端配置  /model add my-api --model 模型名 [--base-url 服务地址]");
        return Ok(());
    }
    let mut labels = rows
        .iter()
        .map(|(id, model)| format!("{model}  ·  {id}"))
        .collect::<Vec<_>>();
    if all {
        labels.push("auto  ·  跟随 Agent 或默认配置".into());
    }
    let current = selection(&chat.hub, &chat.opts).ok();
    let index = rows.iter().position(|&(id, model)| {
        current
            .as_ref()
            .is_some_and(|s| s.provider_id.as_deref() == Some(id) && s.model == model)
    });
    let title = if all {
        "切换模型".into()
    } else {
        format!("切换模型  /  {}", providers[0].id)
    };
    if let Some(i) = terminal::Picker::new(&title, &labels)
        .clickable()
        .current(index)
        .hint("仅切换当前对话，输入模型名或供应商筛选")
        .pick()?
    {
        if let Some(&(id, model)) = rows.get(i) {
            chat.set_model(Some(id.into()), Some(model.into()))?;
        } else {
            chat.set_model(None, None)?;
        }
    }
    Ok(())
}

pub(super) fn configure(chat: &mut Chat, args: &str) -> Result<()> {
    ensure!(
        terminal::is_tty(),
        "请在交互终端中使用 /provider，脚本可用 worldbase models --help"
    );
    let action = match args.trim() {
        "" => {
            let providers = profiles::choices(&chat.hub)?;
            let current = selection(&chat.hub, &chat.opts)
                .ok()
                .and_then(|s| s.provider_id);
            let index = providers
                .iter()
                .position(|p| Some(&p.id) == current.as_ref());
            let mut labels: Vec<_> = providers
                .iter()
                .map(|p| {
                    let label = if p.name.is_empty() || p.name == p.id {
                        p.id.clone()
                    } else {
                        format!("{} ({})", p.name, p.id)
                    };
                    format!("{label}  ·  {} 个模型   {}  →", p.models.len(), p.source)
                })
                .collect();
            labels.extend(
                [
                    "＋ 添加供应商并设为默认",
                    "选择默认供应商和模型",
                    "查看模型和配置来源",
                    "查看外部配置路径或创建模板",
                ]
                .map(str::to_owned),
            );
            let hint = if providers.is_empty() {
                "无需登录，可添加 API 或本地模型"
            } else {
                "选择供应商后再选择模型，仅用于当前对话"
            };
            let Some(i) = terminal::Picker::new("模型供应商", &labels)
                .clickable()
                .current(index)
                .hint(hint)
                .pick()?
            else {
                return Ok(());
            };
            if let Some(p) = providers.get(i) {
                return pick_model(chat, std::slice::from_ref(p), false);
            }
            ["add", "use", "list", "init"][i - providers.len()]
        }
        action => action,
    };
    match action {
        "add" => add(chat),
        "init" => template(chat),
        "use" => use_default(chat),
        "list" => {
            local_path(chat);
            line(&profiles::list(&chat.hub)?);
            Ok(())
        }
        _ => bail!("用法  /provider [add | use | list | init]"),
    }
}
