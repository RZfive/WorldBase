//! User-specified JSON routes are read-only. Never search the checkout, copy
//! their keys into CLI preferences or silently fall through to another account.
use super::{check_label, entry, validate_endpoint, validate_id, validate_key};
use anyhow::{ensure, Context, Result};
use serde::Deserialize;
use std::{
    collections::HashSet,
    fs::File,
    io::Read,
    path::{Path, PathBuf},
};
use worldbase_protocol::types::ProviderEntry;
use worldbase_providers::LOCAL_NO_AUTH_KEY;

#[derive(Deserialize)]
#[serde(untagged)]
enum Config {
    Many(Many),
    One(Route),
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Many {
    #[serde(default, alias = "defaultProvider")]
    active_provider_id: Option<String>,
    providers: Vec<Route>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Route {
    id: String,
    name: Option<String>,
    #[serde(alias = "apiProtocol")]
    protocol: Option<String>,
    #[serde(default)]
    base_url: String,
    #[serde(alias = "activeModel")]
    model: String,
    #[serde(default)]
    models: Vec<String>,
    api_key_env: Option<String>,
    api_key: Option<String>,
    #[serde(default)]
    no_auth: bool,
    temperature: Option<f32>,
    #[serde(default)]
    enable_thinking: bool,
}

pub(super) fn path(dir: &Path) -> PathBuf {
    std::env::var_os("WORLDBASE_CONFIG")
        .map(PathBuf::from)
        .unwrap_or_else(|| dir.join("providers.json"))
}

/// Optional only when the default file does not exist. An explicitly selected
/// but missing/invalid file must never send a prompt via the desktop instead.
pub(super) fn load(dir: &Path) -> Result<Option<(PathBuf, Vec<ProviderEntry>)>> {
    let file = path(dir);
    if std::env::var_os("WORLDBASE_CONFIG").is_none()
        && matches!(std::fs::symlink_metadata(&file), Err(err) if err.kind() == std::io::ErrorKind::NotFound)
    {
        return Ok(None);
    }
    let absolute = file
        .canonicalize()
        .with_context(|| format!("找不到外部供应商配置 {}", file.display()))?;
    let meta = absolute.metadata()?;
    ensure!(meta.is_file(), "外部供应商配置必须是普通文件");
    let mut bytes = Vec::new();
    File::open(&absolute)?
        .take(1024 * 1024 + 1)
        .read_to_end(&mut bytes)?;
    ensure!(bytes.len() <= 1024 * 1024, "外部供应商配置不能超过 1 MiB");
    #[cfg(unix)]
    let private = {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o077 == 0
    };
    #[cfg(not(unix))]
    let private = true;
    Ok(Some((absolute, parse(&bytes, private)?)))
}

fn parse(bytes: &[u8], private: bool) -> Result<Vec<ProviderEntry>> {
    // serde's full error may include the invalid field value (e.g. a key).
    let file = serde_json::from_slice(bytes).map_err(|_| {
        anyhow::anyhow!("外部供应商配置格式错误。请用 worldbase models init [路径] 生成示例")
    })?;
    let (active, routes) = match file {
        Config::One(route) => (None, vec![route]),
        Config::Many(many) => (many.active_provider_id, many.providers),
    };
    ensure!(!routes.is_empty(), "外部供应商列表不能为空");
    let mut entries = Vec::with_capacity(routes.len());
    let mut ids = HashSet::new();
    for route in routes {
        validate_id(&route.id)?;
        ensure!(ids.insert(route.id.clone()), "外部配置中的供应商 ID 重复");
        check_label(&route.model)?;
        let protocol = route.protocol.as_deref().unwrap_or("openai-chat");
        validate_endpoint(protocol, &route.base_url, route.no_auth)?;
        let key = match (route.no_auth, route.api_key, route.api_key_env) {
            (true, None, None) => LOCAL_NO_AUTH_KEY.into(),
            (false, Some(key), None) => {
                ensure!(
                    private,
                    "外部配置含明文密钥，请先执行 chmod 600 或改用 apiKeyEnv"
                );
                validate_key(&key)?.to_owned()
            }
            (false, None, Some(name)) => {
                ensure!(
                    !name.is_empty()
                        && !name.as_bytes()[0].is_ascii_digit()
                        && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_'),
                    "apiKeyEnv 必须是环境变量名称"
                );
                // An unavailable key disables this route only. Other explicitly
                // selected routes, including noAuth on localhost, stay usable.
                let key = std::env::var(name).unwrap_or_default();
                if key.trim().is_empty() {
                    String::new()
                } else {
                    validate_key(&key)?.to_owned()
                }
            }
            _ => {
                anyhow::bail!("每个供应商必须且只能使用 apiKeyEnv、apiKey 或 noAuth: true 其中一项")
            }
        };
        let mut p = entry(&route.id, protocol, route.base_url, key, route.model);
        if let Some(name) = route.name {
            check_label(&name)?;
            p.name = name;
        }
        if let Some(t) = route.temperature {
            ensure!((0.0..=2.0).contains(&t), "temperature 必须在 0 到 2 之间");
            p.temperature = Some(t);
        }
        p.enable_thinking = route.enable_thinking;
        let mut seen = HashSet::new();
        for model in std::iter::once(p.active_model.clone()).chain(route.models) {
            check_label(&model)?;
            if seen.insert(model.clone()) {
                use serde_json::Value::Null;
                if let Some(info) = super::desktop::model_info(&Null, &Null, &model, None, true) {
                    p.models.push(info);
                }
            }
        }
        entries.push(p);
    }
    if let Some(id) = active {
        ensure!(ids.contains(&id), "activeProviderId 未匹配任何供应商");
        entries.sort_by_key(|p| p.id != id);
    }
    Ok(entries)
}

pub(super) fn init(target: &Path) -> Result<()> {
    let template = serde_json::json!({
        "activeProviderId":"local",
        "providers":[
            {"id":"local","protocol":"openai-chat","baseUrl":"http://127.0.0.1:11434/v1","model":"qwen3","noAuth":true},
            {"id":"gw","protocol":"openai-chat","baseUrl":"https://gateway.example/v1","model":"my-model","apiKeyEnv":"MY_API_KEY"}
        ]
    });
    let path = std::path::absolute(target)?;
    let parent = path.parent().context("请输入配置文件路径")?;
    std::fs::create_dir_all(parent)?;
    let mut temp = tempfile::NamedTempFile::new_in(parent)?;
    serde_json::to_writer_pretty(temp.as_file_mut(), &template)?;
    temp.as_file().sync_all()?;
    temp.persist_noclobber(&path)
        .with_context(|| format!("无法创建 {}，不会覆盖已有文件", path.display()))?;
    Ok(())
}
