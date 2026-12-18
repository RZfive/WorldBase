//! Embedded Lua plugin system for WorldBase.
//!
//! A plugin is a directory under `$WORLDBASE_HOME/plugins/<id>/` (or
//! `$HOME/.the-world/plugins/<id>/`) with a `plugin.json` manifest and Lua
//! 5.4 source files. Lua runs in a dedicated worker thread with a restricted
//! sandbox: it only builds request specs and parses provider responses; the
//! Rust host performs all HTTP, SSE, retry and cancellation work.
//!
//! The public surface here is the contract shared with `worldbase-providers`
//! (`LuaChatProvider`) and `worldbase-core` (`plugin.*` RPC methods and the
//! `manage_plugins` tool).

mod files;
mod manifest;
mod registry;
mod request_spec;
mod sandbox;
mod types;

#[cfg(test)]
mod tests;

pub use files::{
    allowed_extensions_description, is_supported_plugin_file, validate_plugin_file_path,
    MAX_FILES_PER_PLUGIN, MAX_FILE_BYTES, MAX_PLUGIN_BYTES,
};
pub use manifest::{
    apply_config_lenient, apply_config_strict, parse_config_schema, ConfigProperty,
    ConfigPropertyType, ConfigSchema, PluginManifest,
};
pub use registry::PluginRegistry;
pub use request_spec::{
    sample_chat_ctx, sample_models_ctx, sample_provider, validate_request_spec, RequestSpec,
    RequestSpecBody, MAX_RETURN_BYTES,
};
pub use sandbox::PluginHost;
pub use types::{
    PluginCheck, PluginDetail, PluginFile, PluginLogEntry, PluginSummary, PluginTestResult,
    PluginTestUsage, PluginValidation, ProviderPlugin,
};

use serde::{Deserialize, Serialize};
use std::fmt;
use std::path::PathBuf;

/// Prefix used by provider `apiProtocol` values that point at a plugin.
pub const PLUGIN_PROTOCOL_PREFIX: &str = "plugin:";

/// Settings key in `worldbase_memory::Store` holding plugin state:
/// `{ "<id>": { "enabled": bool, "config": {...}, "source": "ai"|"manual"|"import" } }`.
pub const SETTINGS_KEY: &str = "plugins";

/// "plugin:<id>" -> Some(id); anything else (or an invalid id) -> None.
pub fn plugin_id_from_protocol(api_protocol: &str) -> Option<&str> {
    let id = api_protocol.strip_prefix(PLUGIN_PROTOCOL_PREFIX)?;
    if is_valid_plugin_id(id) {
        Some(id)
    } else {
        None
    }
}

/// Plugin ids match `^[a-z][a-z0-9-]{1,40}$`.
pub fn is_valid_plugin_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    if bytes.len() < 2 || bytes.len() > 41 {
        return false;
    }
    if !bytes[0].is_ascii_lowercase() {
        return false;
    }
    bytes[1..]
        .iter()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
}

/// Default plugin root, following the same environment rules as
/// `worldbase_default_skills_dir()`: `$WORLDBASE_HOME/plugins`, otherwise
/// `$HOME/.the-world/plugins`.
pub fn worldbase_default_plugins_dir() -> PathBuf {
    let base = if let Ok(home) = std::env::var("WORLDBASE_HOME") {
        PathBuf::from(home)
    } else {
        let home = std::env::var("HOME").unwrap_or_else(|_| ".".into());
        PathBuf::from(home).join(".the-world")
    };
    base.join("plugins")
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PluginErrorCode {
    InvalidManifest,
    InvalidFile,
    NotFound,
    IoError,
    LuaSyntax,
    LuaRuntime,
    MissingHook,
    Timeout,
    ResourceLimit,
    InvalidOutput,
    InvalidConfig,
    Disabled,
    Unsupported,
}

impl PluginErrorCode {
    /// Stable string form. The three runtime limit codes carry the
    /// `plugin_` prefix so upstream error matching is unambiguous.
    pub fn as_str(&self) -> &'static str {
        match self {
            PluginErrorCode::InvalidManifest => "invalid_manifest",
            PluginErrorCode::InvalidFile => "invalid_file",
            PluginErrorCode::NotFound => "not_found",
            PluginErrorCode::IoError => "io_error",
            PluginErrorCode::LuaSyntax => "lua_syntax",
            PluginErrorCode::LuaRuntime => "lua_runtime",
            PluginErrorCode::MissingHook => "missing_hook",
            PluginErrorCode::Timeout => "plugin_timeout",
            PluginErrorCode::ResourceLimit => "plugin_resource_limit",
            PluginErrorCode::InvalidOutput => "plugin_invalid_output",
            PluginErrorCode::InvalidConfig => "invalid_config",
            PluginErrorCode::Disabled => "disabled",
            PluginErrorCode::Unsupported => "unsupported",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PluginError {
    pub code: PluginErrorCode,
    pub message: String,
}

impl PluginError {
    pub fn new(code: PluginErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    pub fn code_str(&self) -> &'static str {
        self.code.as_str()
    }

    pub(crate) fn io(context: impl fmt::Display, err: impl fmt::Display) -> Self {
        Self::new(PluginErrorCode::IoError, format!("{context}: {err}"))
    }
}

impl fmt::Display for PluginError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.code_str(), self.message)
    }
}

impl std::error::Error for PluginError {}

pub type PluginResult<T> = Result<T, PluginError>;
