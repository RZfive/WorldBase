//! The terminal owns only its explicit choices and CLI-created providers.
//! Desktop settings and the shared provider registry are read-only inputs.
mod desktop;
pub(crate) mod embedding;
mod external;
#[cfg(test)]
mod tests;

use anyhow::{ensure, Context, Result};
use clap::Subcommand;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::io::{IsTerminal, Read};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use worldbase_core::Hub;
use worldbase_protocol::types::{ProviderConfig, ProviderEntry, ProvidersConfig};
use worldbase_providers::LOCAL_NO_AUTH_KEY;

pub use desktop::home;

pub const EFFORTS: [&str; 8] = [
    "none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra",
];

pub fn efforts(hub: &Hub, route: Option<&Selection>) -> Result<Vec<&'static str>> {
    if let Some(Selection {
        provider_id: Some(id),
        model,
        source: "桌面端",
    }) = route
    {
        return desktop::efforts(hub.store.data_dir(), id, model);
    }
    Ok(EFFORTS.to_vec())
}

#[derive(Subcommand)]
pub enum Command {
    /// 查看可用模型，管理终端专用供应商与默认模型
    Models {
        #[command(subcommand)]
        action: Option<ModelCommand>,
    },
}

#[derive(Subcommand)]
pub enum ModelCommand {
    /// 创建独立供应商 JSON 配置模板，保留任何已有文件
    Init { path: Option<PathBuf> },
    /// 列出可用供应商、模型及来源
    List,
    /// 保存并选用终端供应商（密钥保存在 cli-models.json，Unix 权限 0600）
    Add {
        id: String,
        #[arg(long)]
        model: String,
        #[arg(long, default_value = "openai-chat", value_parser = ["openai-chat", "openai-responses", "anthropic"])]
        protocol: String,
        /// 兼容网关地址，留空使用协议默认地址
        #[arg(long, default_value = "")]
        base_url: String,
        /// 从管道读取 API 密钥，省略时在交互终端隐藏输入
        #[arg(long)]
        key_stdin: bool,
        /// 仅向回环地址发送免认证的 OpenAI Chat 请求
        #[arg(long, conflicts_with = "key_stdin")]
        no_auth: bool,
    },
    /// 选择终端默认供应商和模型，使用 auto 跟随外部配置或桌面
    Use { id: String, model: Option<String> },
    /// 删除仅在终端添加的供应商
    Remove { id: String },
}

#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Local {
    providers: Vec<ProviderEntry>,
    default_provider: Option<String>,
    default_model: Option<String>,
    // Keep terminal preferences separate for each selected external file.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    external_choices: BTreeMap<PathBuf, (String, Option<String>)>,
}

impl Local {
    fn load(dir: &Path) -> Result<Self> {
        let path = dir.join("cli-models.json");
        match std::fs::symlink_metadata(&path) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Self::default()),
            Err(e) => return Err(e.into()),
            Ok(meta) => {
                ensure!(meta.is_file(), "cli-models.json 必须是普通文件");
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    ensure!(
                        meta.permissions().mode() & 0o077 == 0,
                        "请先对 {} 执行 chmod 600",
                        path.display()
                    );
                }
            }
        }
        serde_json::from_slice(&std::fs::read(path)?)
            .map_err(|_| anyhow::anyhow!("cli-models.json 格式错误，请检查终端模型配置"))
    }

    fn save(&self, dir: &Path) -> Result<()> {
        let mut file = tempfile::NamedTempFile::new_in(dir)?;
        serde_json::to_writer(file.as_file_mut(), self)?;
        file.as_file_mut().sync_all()?;
        file.persist(dir.join("cli-models.json"))?;
        Ok(())
    }

    fn select(&mut self, id: Option<String>, model: Option<String>) {
        self.default_provider = id;
        self.default_model = model;
    }

    fn remove(&mut self, id: &str) -> Result<()> {
        let before = self.providers.len();
        self.providers.retain(|entry| entry.id != id);
        ensure!(
            self.providers.len() < before,
            "找不到终端添加的供应商，桌面配置请在桌面端修改"
        );
        self.external_choices
            .retain(|_, (selected, _)| selected != id);
        if self.default_provider.as_deref() == Some(id) {
            self.select(None, None);
        }
        Ok(())
    }
}

#[derive(Clone, Debug)]
pub struct Selection {
    pub provider_id: Option<String>,
    pub model: String,
    pub source: &'static str,
}

const SETUP: &str = "无需登录即可使用模型。请用 /model add 或 worldbase models init 配置供应商，或设置 OPENAI_API_KEY / ANTHROPIC_API_KEY。";

struct Catalog {
    external: Option<PathBuf>,
    entries: Vec<(ProviderEntry, &'static str)>,
    local: Local,
}

fn entry(
    id: &str,
    protocol: &str,
    base_url: String,
    api_key: String,
    model: String,
) -> ProviderEntry {
    ProviderEntry {
        id: id.into(),
        name: id.into(),
        base_url,
        api_key,
        api_protocol: protocol.into(),
        active_model: model,
        models: vec![],
        temperature: None,
        enable_thinking: false,
        image_generation: false,
    }
}

fn environment() -> Vec<ProviderEntry> {
    let mut result = vec![];
    for (prefix, id, protocol, default_model) in [
        (
            "ANTHROPIC",
            "env-anthropic",
            "anthropic",
            "claude-sonnet-4-20250514",
        ),
        ("OPENAI", "env-openai", "openai-chat", "gpt-4o"),
    ] {
        let Ok(key) = std::env::var(format!("{prefix}_API_KEY")) else {
            continue;
        };
        if key.trim().is_empty() || key.trim() == LOCAL_NO_AUTH_KEY {
            continue;
        }
        result.push(entry(
            id,
            protocol,
            std::env::var(format!("{prefix}_BASE_URL")).unwrap_or_default(),
            key,
            std::env::var("WORLDBASE_MODEL").unwrap_or_else(|_| default_model.into()),
        ));
    }
    result
}

fn usable(entry: &ProviderEntry) -> bool {
    !entry.active_model.trim().is_empty()
        && (!entry.api_key.trim().is_empty()
            || worldbase_providers::plugin_protocol_id(&entry.api_protocol).is_some())
}

fn check_label(value: &str) -> Result<()> {
    ensure!(
        !value.trim().is_empty() && !value.contains(char::is_control),
        "供应商和模型名称不能为空或包含控制字符"
    );
    Ok(())
}

impl Catalog {
    fn load(hub: &Hub) -> Result<Self> {
        Self::read(hub, false)
    }

    fn read(hub: &Hub, include_images: bool) -> Result<Self> {
        let dir = hub.store.data_dir();
        let external = external::load(dir)?;
        let local = Local::load(dir)?;
        let (external, mut entries) = match external {
            Some((path, routes)) => (
                Some(path),
                routes.into_iter().map(|p| (p, "外部配置")).collect(),
            ),
            None => (None, Self::desktop_entries(hub, include_images)?),
        };
        for p in &local.providers {
            if p.api_key == LOCAL_NO_AUTH_KEY {
                validate_endpoint(&p.api_protocol, &p.base_url, true)?;
            }
            // An external file takes precedence even on ID collisions.
            if !entries.iter().any(|(other, _)| other.id == p.id) {
                entries.push((p.clone(), "CLI"));
            }
        }
        entries.extend(environment().into_iter().map(|p| (p, "环境变量")));
        Ok(Self {
            external,
            entries,
            local,
        })
    }

    fn desktop_entries(
        hub: &Hub,
        include_images: bool,
    ) -> Result<Vec<(ProviderEntry, &'static str)>> {
        let dir = hub.store.data_dir();
        let persisted: ProvidersConfig = hub
            .store
            .get_setting("providers")?
            .map(serde_json::from_value)
            .transpose()
            .map_err(|_| anyhow::anyhow!("共享供应商配置格式错误"))?
            .unwrap_or_default();
        let (mut config, source) = match desktop::read(dir, &persisted, include_images)? {
            Some(desktop) => (desktop, "桌面端"),
            None => (persisted, "Harness"),
        };
        let active = config.active_provider_id.as_deref();
        config
            .providers
            .sort_by_key(|p| Some(p.id.as_str()) != active);
        let mut entries: Vec<_> = config.providers.into_iter().map(|p| (p, source)).collect();
        if entries.is_empty() && source == "Harness" {
            if let Some(value) = hub.store.get_setting("provider")? {
                let old: ProviderConfig = serde_json::from_value(value)
                    .map_err(|_| anyhow::anyhow!("旧版供应商配置格式错误"))?;
                if matches!(
                    old.kind.as_str(),
                    "anthropic" | "openai" | "openai-compatible"
                ) {
                    entries.push((
                        entry(
                            "legacy",
                            &old.kind,
                            old.base_url.unwrap_or_default(),
                            old.api_key,
                            old.model,
                        ),
                        source,
                    ));
                }
            }
        }
        ensure!(
            !entries.iter().any(|(p, _)| p.api_key == LOCAL_NO_AUTH_KEY),
            "桌面供应商不能使用本地免密保留值"
        );
        Ok(entries)
    }

    fn preference(&self) -> (Option<&str>, Option<&str>) {
        match &self.external {
            Some(file) => self
                .local
                .external_choices
                .get(file)
                .map(|(id, model)| (Some(id.as_str()), model.as_deref()))
                .unwrap_or_default(),
            None => (
                self.local.default_provider.as_deref(),
                self.local.default_model.as_deref(),
            ),
        }
    }

    fn select(&mut self, id: Option<String>, model: Option<String>) {
        if let Some(file) = &self.external {
            if let Some(id) = id {
                self.local
                    .external_choices
                    .insert(file.clone(), (id, model));
            } else {
                self.local.external_choices.remove(file);
            }
        } else {
            self.local.select(id, model);
        }
    }

    fn media_config(self) -> Result<ProvidersConfig> {
        let default = self.preference().0.map(str::to_owned);
        let mut providers = vec![];
        for (mut p, _) in self.entries {
            if p.api_key.trim().is_empty() {
                continue;
            }
            // Studio treats an empty model catalog as compatible with every
            // image request. Declare capabilities for single-model profiles.
            if p.models.is_empty() && !p.active_model.is_empty() {
                use serde_json::Value::Null;
                if let Some(info) = desktop::model_info(&Null, &Null, &p.active_model, None, true) {
                    p.models.push(info);
                }
            }
            if !p.models.is_empty() {
                providers.push(p);
            }
        }
        // Core's mobile demo returns a placeholder when the list is empty.
        ensure!(
            !providers.is_empty(),
            "请先配置带 API 密钥的模型。运行 worldbase models 查看可用供应商"
        );
        Ok(ProvidersConfig {
            active_provider_id: default.or_else(|| providers.first().map(|p| p.id.clone())),
            providers,
        })
    }

    fn choose(&self, provider: Option<&str>, model: Option<&str>) -> Result<Selection> {
        let (default_provider, default_model) = self.preference();
        let requested = provider.or(default_provider);
        let (p, source) = match requested {
            Some(id) => {
                let mut matches = self.entries.iter().filter(|(p, _)| p.id == id);
                let selected = matches.next().context("未找到所选供应商。运行 worldbase models 查看，或用 worldbase models use auto 重置")?;
                ensure!(matches.next().is_none(), "供应商 ID 存在冲突，请先更名");
                selected
            }
            // Skip media-only providers. Do not silently transfer a conversation
            // to the next supplier when the selected chat key is missing.
            None => self
                .entries
                .iter()
                .find(|(p, _)| !p.active_model.trim().is_empty())
                .context(SETUP)?,
        };
        if *source == "外部配置" && p.api_key.is_empty() {
            anyhow::bail!(
                "外部供应商缺少密钥，请设置 apiKeyEnv 指向的环境变量，或显式选择其他供应商"
            );
        }
        ensure!(usable(p), "该供应商缺少密钥或可用对话模型。{SETUP}");
        let model = model
            .or_else(|| {
                if provider.is_none() {
                    default_model
                } else {
                    None
                }
            })
            .unwrap_or(&p.active_model);
        check_label(&p.id)?;
        check_label(model)?;
        Ok(Selection {
            provider_id: Some(p.id.clone()),
            model: model.into(),
            source,
        })
    }

    fn display(&self) -> String {
        let default = self.choose(None, None);
        let mut lines = vec![];
        for (p, source) in &self.entries {
            let active = default
                .as_ref()
                .ok()
                .filter(|s| s.provider_id.as_ref() == Some(&p.id));
            let mark = if active.is_some() { '*' } else { ' ' };
            let model = active.map_or(p.active_model.as_str(), |s| &s.model);
            let status = if p.api_key == LOCAL_NO_AUTH_KEY {
                " · 本地免密"
            } else if usable(p) {
                ""
            } else {
                " · 未配置密钥或对话模型"
            };
            let clean = |s: &str| crate::terminal::clean(&s.replace(char::is_control, ""));
            let name = if p.name.is_empty() || p.name == p.id {
                String::new()
            } else {
                format!(" ({})", clean(&p.name))
            };
            lines.push(format!(
                "{mark} {}{name}  {}  · {source} · {}{status}",
                clean(&p.id),
                clean(model),
                clean(&p.api_protocol)
            ));
            let others: Vec<_> = p
                .models
                .iter()
                .map(|m| &m.id)
                .filter(|id| *id != model)
                .map(|id| clean(id))
                .collect();
            if !others.is_empty() {
                lines.push(format!("    {}", others.join("  ")));
            }
        }
        if let Err(error) = default {
            lines.push(error.to_string());
        }
        lines.join("\n")
    }
}

pub fn list(hub: &Hub) -> Result<String> {
    Ok(Catalog::load(hub)?.display())
}

pub fn prepare_media(hub: &Hub) -> Result<()> {
    hub.set_runtime_providers(Catalog::read(hub, true)?.media_config()?);
    Ok(())
}

/// A picker only receives display metadata, never keys or endpoints.
pub struct ProviderChoice {
    pub id: String,
    pub name: String,
    pub source: &'static str,
    pub models: Vec<String>,
}

pub fn choices(hub: &Hub) -> Result<Vec<ProviderChoice>> {
    let catalog = Catalog::load(hub)?;
    let default = catalog.choose(None, None).ok();
    let mut rows = vec![];
    for (p, source) in catalog.entries {
        if !usable(&p) || check_label(&p.id).is_err() {
            continue;
        }
        let preferred = default
            .as_ref()
            .filter(|s| s.provider_id.as_ref() == Some(&p.id));
        let mut seen = std::collections::HashSet::new();
        let models = preferred
            .into_iter()
            .map(|s| s.model.clone())
            .chain([p.active_model])
            .chain(p.models.into_iter().map(|m| m.id))
            .filter(|m| check_label(m).is_ok() && seen.insert(m.clone()))
            .collect::<Vec<_>>();
        if !models.is_empty() {
            rows.push(ProviderChoice {
                id: p.id,
                name: p.name,
                source,
                models,
            });
        }
    }
    if let Some(default) = default {
        rows.sort_by_key(|p| Some(&p.id) != default.provider_id.as_ref());
    }
    Ok(rows)
}

/// Resolve on each send so a revoked or changed desktop key does not stay
/// active across turns. Never write an environment key to shared settings.
pub fn resolve(hub: &Hub, provider: Option<&str>, model: Option<&str>) -> Result<Selection> {
    let (selection, mut providers) = if provider == Some("mock") {
        let name = model.unwrap_or("mock-1");
        check_label(name)?;
        (
            Selection {
                provider_id: Some("mock".into()),
                model: name.into(),
                source: "模拟",
            },
            vec![entry(
                "mock",
                "mock",
                String::new(),
                String::new(),
                name.into(),
            )],
        )
    } else {
        let catalog = Catalog::load(hub)?;
        let selection = catalog.choose(provider, model)?;
        let entries = catalog
            .entries
            .into_iter()
            .map(|(p, _)| p)
            .filter(usable)
            .collect();
        (selection, entries)
    };
    // Child runs without their own binding inherit this terminal's choice.
    if let Some(active) = providers
        .iter_mut()
        .find(|p| Some(&p.id) == selection.provider_id.as_ref())
    {
        active.active_model = selection.model.clone();
    }
    hub.set_runtime_providers(ProvidersConfig {
        active_provider_id: selection.provider_id.clone(),
        providers,
    });
    Ok(selection)
}

fn read_key(key_stdin: bool) -> Result<String> {
    use crate::terminal::{ctrl, is_tty, Raw};
    use crossterm::event::{read, Event, KeyCode, KeyEventKind};
    let mut key = String::new();
    if key_stdin {
        ensure!(
            !std::io::stdin().is_terminal(),
            "请将密钥通过管道传给 --key-stdin，或省略该参数以隐藏输入"
        );
        std::io::stdin()
            .lock()
            .take(16_385)
            .read_to_string(&mut key)?;
        return Ok(key);
    }
    ensure!(is_tty(), "非交互环境请将密钥通过管道传给 --key-stdin");
    if crate::tui::active() {
        return crate::tui::secret();
    }
    let _raw = Raw::enter()?;
    eprint!("API Key（隐藏输入 · 回车保存 · Esc 取消） ");
    loop {
        match read()? {
            Event::Paste(text) => key.push_str(text.trim()),
            Event::Key(k) if k.kind != KeyEventKind::Release => match k.code {
                KeyCode::Enter => break,
                KeyCode::Backspace => {
                    key.pop();
                }
                _ if k.code == KeyCode::Esc || ctrl(&k, 'c') || ctrl(&k, 'd') => {
                    eprint!("\r\n");
                    anyhow::bail!("已取消，未保存密钥")
                }
                _ if ctrl(&k, 'u') => key.clear(),
                KeyCode::Char(c) if !c.is_control() => key.push(c),
                _ => {}
            },
            _ => {}
        }
        ensure!(key.len() <= 16_384, "密钥过长");
    }
    eprint!("\r\n");
    Ok(key)
}

pub fn validate_id(id: &str) -> Result<()> {
    ensure!(
        !matches!(
            id,
            "mock" | "auto" | "env-openai" | "env-anthropic" | "legacy"
        ) && !id.is_empty()
            && id.len() <= 128
            && !id.starts_with('-')
            && id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b)),
        "请选择非保留的供应商 ID（字母、数字、-、_、.）"
    );
    Ok(())
}

pub fn validate_endpoint(protocol: &str, base_url: &str, no_key: bool) -> Result<()> {
    ensure!(
        matches!(protocol, "openai-chat" | "openai-responses" | "anthropic"),
        "不支持该模型协议"
    );
    if base_url.is_empty() && !no_key {
        return Ok(());
    }
    let url = reqwest::Url::parse(base_url).context("API 地址格式错误")?;
    ensure!(
        matches!(url.scheme(), "https" | "http")
            && url.host().is_some()
            && url.username().is_empty()
            && url.password().is_none()
            && url.query().is_none()
            && url.fragment().is_none()
            && !base_url.contains(char::is_control),
        "请使用不含凭证或查询参数的 HTTP(S) 地址"
    );
    if no_key {
        let host = url.host_str().unwrap_or_default();
        let loopback = host == "localhost"
            || host
                .trim_matches(['[', ']'])
                .parse::<std::net::IpAddr>()
                .is_ok_and(|ip| ip.is_loopback());
        ensure!(
            protocol == "openai-chat" && loopback,
            "本地免密只支持使用 openai-chat 的回环地址（localhost、127.0.0.1 或 [::1]）"
        );
    }
    Ok(())
}

fn validate_key(key: &str) -> Result<&str> {
    ensure!(key.len() <= 16_384, "密钥过长");
    let key = key.trim();
    ensure!(
        !key.is_empty() && key != LOCAL_NO_AUTH_KEY && !key.contains(char::is_control),
        "请提供单行 API 密钥"
    );
    Ok(key)
}

fn add(
    catalog: &mut Catalog,
    id: String,
    model: String,
    protocol: String,
    base_url: String,
    no_key: bool,
    input: impl FnOnce() -> Result<String>,
) -> Result<()> {
    validate_id(&id)?;
    ensure!(
        !catalog.entries.iter().any(|(p, _)| p.id == id),
        "该供应商 ID 已存在，请换一个 ID"
    );
    check_label(&model)?;
    validate_endpoint(&protocol, &base_url, no_key)?;
    let key = if no_key {
        LOCAL_NO_AUTH_KEY.to_owned()
    } else {
        validate_key(&input()?)?.to_owned()
    };
    catalog
        .local
        .providers
        .push(entry(&id, &protocol, base_url, key, model));
    catalog.select(Some(id), None);
    Ok(())
}

pub fn add_interactive(
    hub: &Hub,
    id: String,
    model: String,
    protocol: String,
    base_url: String,
    no_key: bool,
) -> Result<()> {
    let mut catalog = Catalog::load(hub)?;
    add(&mut catalog, id, model, protocol, base_url, no_key, || {
        read_key(false)
    })?;
    catalog.local.save(hub.store.data_dir())
}

pub fn set_default(hub: &Hub, id: &str, model: Option<&str>) -> Result<()> {
    let mut catalog = Catalog::load(hub)?;
    if id == "auto" {
        ensure!(model.is_none(), "auto 无需指定模型");
        catalog.select(None, None);
    } else {
        catalog.choose(Some(id), model)?;
        catalog.select(Some(id.into()), model.map(str::to_owned));
    }
    catalog.local.save(hub.store.data_dir())
}

pub fn config_path(hub: &Hub) -> PathBuf {
    external::path(hub.store.data_dir())
}

pub fn init(hub: &Hub) -> Result<()> {
    external::init(&config_path(hub))
}

pub async fn execute(hub: &Arc<Hub>, command: Command) -> Result<()> {
    let Command::Models { action } = command;
    match action.unwrap_or(ModelCommand::List) {
        ModelCommand::Init { path } => {
            let target = path.unwrap_or_else(|| config_path(hub));
            external::init(&target)?;
            crate::tui::line(&crate::terminal::clean(&format!(
                "已创建 {}。修改模型名和地址后用 worldbase --config \"{}\" models 检查。",
                target.display(),
                target.display()
            )));
            return Ok(());
        }
        ModelCommand::List => {}
        ModelCommand::Add {
            id,
            model,
            protocol,
            base_url,
            key_stdin,
            no_auth,
        } => {
            let mut catalog = Catalog::load(hub)?;
            add(&mut catalog, id, model, protocol, base_url, no_auth, || {
                read_key(key_stdin)
            })?;
            catalog.local.save(hub.store.data_dir())?;
        }
        ModelCommand::Use { id, model } => set_default(hub, &id, model.as_deref())?,
        ModelCommand::Remove { id } => {
            let mut local = Local::load(hub.store.data_dir())?;
            local.remove(&id)?;
            local.save(hub.store.data_dir())?;
        }
    }
    crate::tui::line(&list(hub)?);
    Ok(())
}
