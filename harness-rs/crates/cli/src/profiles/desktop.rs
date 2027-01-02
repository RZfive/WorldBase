//! Match Electron's app.setPath('userData', join(appData, 'WorldBase')).
//! settings.json owns provider enablement, keys and selection. The Rust
//! registry may predate the last desktop edit or not exist yet.
use super::entry;
use anyhow::{ensure, Result};
use serde_json::Value;
use std::path::{Path, PathBuf};
use worldbase_protocol::types::{ModelInfo, ProviderEntry, ProvidersConfig};

pub fn home() -> PathBuf {
    if let Some(explicit) = std::env::var_os("WORLDBASE_HOME").filter(|s| !s.is_empty()) {
        return explicit.into();
    }
    // Never implicitly load secrets or plugins from the current checkout.
    let Some(home) = std::env::home_dir().filter(|p| p.is_absolute()) else {
        // Main reports an empty data directory before opening any stores.
        return PathBuf::new();
    };
    #[cfg(target_os = "macos")]
    let app_data = home.join("Library/Application Support");
    #[cfg(windows)]
    let app_data = std::env::var_os("APPDATA")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .unwrap_or_else(|| home.join("AppData/Roaming"));
    #[cfg(not(any(windows, target_os = "macos")))]
    let app_data = std::env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .unwrap_or_else(|| home.join(".config"));
    let desktop = app_data.join("WorldBase");
    let legacy = home.join(".the-world");
    // A fresh terminal installation must already use the directory a future
    // desktop installation will open. Keep an existing standalone profile
    // when Electron has not yet created any data. Never merge credentials.
    if has_profile(&legacy) && !has_profile(&desktop) {
        return legacy;
    }
    desktop
}

fn has_profile(path: &Path) -> bool {
    [
        "app.sqlite",
        "settings.json",
        "cli-models.json",
        "providers.json",
        "conversations",
        "online-groups",
        "projects",
        "skills",
        "agents",
    ]
    .iter()
    .any(|name| path.join(name).exists())
}

pub(super) fn text(value: &Value) -> &str {
    value.as_str().unwrap_or_default().trim()
}

// Match SettingsStore's legacy protocol migration and auto-detection.
fn protocol<'a>(row: &'a Value, base_url: &str) -> &'a str {
    for raw in [text(&row["apiProtocol"]), text(&row["detectedApiProtocol"])] {
        match raw {
            "openai" | "openai-chat" => return "openai-chat",
            "openai-responses" | "anthropic" => return raw,
            _ if worldbase_providers::plugin_protocol_id(raw).is_some() => return raw,
            _ => {}
        }
    }
    if base_url.to_ascii_lowercase().contains("anthropic.com") {
        "anthropic"
    } else {
        "openai-chat"
    }
}

pub(super) fn read_settings(dir: &Path) -> Result<Option<Value>> {
    let bytes = match std::fs::read(dir.join("settings.json")) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.into()),
    };
    let settings: Value = serde_json::from_slice(&bytes)
        .map_err(|_| anyhow::anyhow!("桌面 settings.json 格式错误，请检查后重试"))?;
    Ok(Some(settings))
}

// Use the same declared/allowed intersection as the desktop strength menu.
// Only the selected desktop route consults this file, and only on menu open.
pub(super) fn efforts(dir: &Path, id: &str, model: &str) -> Result<Vec<&'static str>> {
    let settings = read_settings(dir)?.unwrap_or_default();
    let Some(provider) = settings["aiProviders"]["providers"]
        .as_array()
        .and_then(|p| p.iter().find(|row| text(&row["id"]) == id))
    else {
        return Ok(super::EFFORTS.to_vec());
    };
    let caps = &provider["modelCapabilities"][model];
    let levels = |key: &str| {
        super::EFFORTS
            .into_iter()
            .filter(|level| {
                caps[key]
                    .as_array()
                    .is_some_and(|values| values.iter().any(|v| v == *level))
            })
            .collect::<Vec<_>>()
    };
    let mut declared = levels("reasoningEfforts");
    let allowed = levels("allowedReasoningEfforts");
    if declared.is_empty() {
        declared = super::EFFORTS.to_vec();
    }
    let intersection: Vec<_> = declared
        .iter()
        .copied()
        .filter(|v| allowed.contains(v))
        .collect();
    Ok(if intersection.is_empty() {
        declared
    } else {
        intersection
    })
}

pub fn read(
    dir: &Path,
    synced: &ProvidersConfig,
    include_images: bool,
) -> Result<Option<ProvidersConfig>> {
    let Some(settings) = read_settings(dir)? else {
        return Ok(None);
    };
    let catalog = &settings["aiProviders"];
    let Some(rows) = catalog["providers"].as_array() else {
        ensure!(catalog.is_null(), "桌面 aiProviders 配置格式错误");
        let base_url = text(&settings["aiBaseUrl"]).trim_end_matches('/');
        if text(&settings["aiApiKey"]).is_empty() {
            // An explicit removal invalidates any stale SQLite copy. The
            // terminal can still select standalone or environment providers.
            return Ok(settings.get("aiApiKey").map(|_| ProvidersConfig::default()));
        }
        let model = text(&settings["aiModel"]);
        return Ok(Some(ProvidersConfig {
            active_provider_id: Some("default".into()),
            providers: vec![entry(
                "default",
                protocol(&Value::Null, base_url),
                base_url.into(),
                text(&settings["aiApiKey"]).into(),
                if model.is_empty() { "gpt-4o" } else { model }.into(),
            )],
        }));
    };
    let ids = rows
        .iter()
        .map(|v| text(&v["id"]))
        .filter(|v| !v.is_empty())
        .collect::<Vec<_>>();
    let enabled = catalog["enabledProviderIds"]
        .as_array()
        .into_iter()
        .flatten()
        .map(text)
        .filter(|id| ids.contains(id))
        .collect::<Vec<_>>();
    let selected = text(&catalog["activeProviderId"]);
    let active = if ids.contains(&selected) {
        selected
    } else {
        enabled
            .first()
            .or_else(|| ids.first())
            .copied()
            .unwrap_or_default()
    };
    let mut providers = vec![];
    for row in rows {
        let id = text(&row["id"]);
        if id.is_empty() || (id != active && !enabled.contains(&id)) {
            continue;
        }
        let base_url = text(&row["baseUrl"]).trim_end_matches('/');
        let mut p = entry(
            id,
            protocol(row, base_url),
            base_url.into(),
            text(&row["apiKey"]).into(),
            text(&row["activeModel"]).into(),
        );
        p.name = text(&row["name"]).into();
        p.temperature = row["temperature"].as_f64().map(|t| t.clamp(0., 2.) as f32);
        p.enable_thinking = row["enableThinking"] == true;
        // Only carry synced prices and capability metadata across an exact
        // provider match. A stale key or gateway must never be reused.
        let previous = synced.providers.iter().find(|old| {
            old.id == p.id
                && old.api_protocol == p.api_protocol
                && old.base_url == p.base_url
                && old.api_key == p.api_key
        });
        for model in row["models"].as_array().into_iter().flatten() {
            let name = if model.is_string() {
                text(model)
            } else {
                text(&model["name"])
            };
            if name.is_empty() {
                continue;
            }
            if let Some(info) = model_info(row, model, name, previous, include_images) {
                p.models.push(info);
            }
        }
        if !p.models.iter().any(|m| m.id == p.active_model) {
            p.active_model = p.models.first().map(|m| m.id.clone()).unwrap_or_default();
        }
        providers.push(p);
    }
    Ok(Some(ProvidersConfig {
        providers,
        active_provider_id: Some(active.into()),
    }))
}

// Legacy settings lack capability fields. Match common desktop media families,
// while giving explicit opt-outs and the synchronized registry precedence.
fn image_defaults(name: &str) -> (bool, bool) {
    let model = name
        .rsplit('/')
        .next()
        .unwrap_or(name)
        .to_lowercase()
        .replace(['.', '_', ' '], "-");
    if ["image-edit", "seededit", "inpainting"]
        .iter()
        .any(|s| model.contains(s))
    {
        return (false, true);
    }
    let both = model.starts_with("gpt-image")
        || model.starts_with("nano-banana")
        || model.starts_with("nanobanana")
        || (model.starts_with("gemini-") && model.contains("-image"))
        || model.contains("seedream-4")
        || model.contains("seedream-5");
    let generate = both
        || [
            "dall-e",
            "imagen",
            "qwen-image",
            "seedream",
            "doubao-seedream",
            "flux",
            "stable-diffusion",
            "sdxl",
            "grok-imagine-image",
            "cogview",
        ]
        .iter()
        .any(|s| model.starts_with(s));
    (generate, both)
}

pub(super) fn model_info(
    row: &Value,
    raw: &Value,
    name: &str,
    previous: Option<&ProviderEntry>,
    include_images: bool,
) -> Option<ModelInfo> {
    let caps = &row["modelCapabilities"][name];
    let old = previous.and_then(|p| p.models.iter().find(|m| m.id == name));
    let inferred = image_defaults(name);
    let image_generation = caps["imageGeneration"]
        .as_bool()
        .unwrap_or_else(|| old.map_or(inferred.0, |m| m.image_generation));
    let image_editing = caps["imageEditing"]
        .as_bool()
        .unwrap_or_else(|| old.map_or(inferred.1, |m| m.image_editing));
    let media = image_generation
        || image_editing
        || caps["audioGeneration"] == true
        || caps["videoGeneration"] == true;
    if !(caps["languageModel"].as_bool().unwrap_or(!media)
        || (include_images && (image_generation || image_editing)))
    {
        return None;
    }
    let calibration = &row["modelCalibrations"][name];
    let prices = &calibration["pricing"];
    let window = calibration["contextWindow"]
        .as_u64()
        .or_else(|| raw["contextWindow"].as_u64())
        .or_else(|| row["modelContextWindows"][name].as_u64())
        .and_then(|n| u32::try_from(n).ok())
        .filter(|n| *n > 0)
        .or_else(|| old.and_then(|m| m.context_window_tokens));
    Some(ModelInfo {
        id: name.into(),
        context_window_k: window.map_or_else(
            || old.map_or(0, |m| m.context_window_k),
            |n| n.div_ceil(1000),
        ),
        context_window_tokens: window,
        max_output_tokens: calibration["maxOutputTokens"]
            .as_u64()
            .or_else(|| raw["maxOutputTokens"].as_u64())
            .and_then(|n| u32::try_from(n).ok())
            .filter(|n| *n > 0)
            .or_else(|| old.and_then(|m| m.max_output_tokens)),
        input_price: prices["inputPerMillion"]
            .as_f64()
            .unwrap_or_else(|| old.map_or(0., |m| m.input_price)),
        output_price: prices["outputPerMillion"]
            .as_f64()
            .unwrap_or_else(|| old.map_or(0., |m| m.output_price)),
        cache_read_price: prices["cacheReadPerMillion"]
            .as_f64()
            .unwrap_or_else(|| old.map_or(0., |m| m.cache_read_price)),
        image_generation,
        image_editing,
        persistent_reasoning: caps["persistentReasoning"] == true,
    })
}
