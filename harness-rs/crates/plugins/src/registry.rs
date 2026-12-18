use crate::files::{
    read_text_file, scan_plugin_dir, validate_files, write_plugin_files, TempPluginDir,
};
use crate::manifest::{
    apply_config_lenient, apply_config_strict, PluginManifest, CAPABILITY_PROVIDER_CHAT,
    CAPABILITY_PROVIDER_MODELS, SUPPORTED_KIND_PROVIDER,
};
use crate::request_spec::{
    sample_chat_ctx, sample_models_ctx, sample_provider, validate_request_spec,
};
use crate::sandbox::{missing_hooks, LogBuffer, PluginHost, DEFAULT_TIMEOUT};
use crate::types::{
    PluginCheck, PluginDetail, PluginFile, PluginLogEntry, PluginSummary, PluginTestResult,
    PluginValidation, ProviderPlugin,
};
use crate::{is_valid_plugin_id, PluginError, PluginErrorCode, PluginResult, SETTINGS_KEY};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::{BTreeMap, HashMap, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use worldbase_memory::Store;

const VALID_SOURCES: [&str; 3] = ["ai", "manual", "import"];

fn default_source() -> String {
    "ai".to_string()
}

fn default_true() -> bool {
    true
}

fn empty_object() -> Value {
    Value::Object(Map::new())
}

fn is_valid_source(source: &str) -> bool {
    VALID_SOURCES.contains(&source)
}

/// State persisted under the `plugins` settings key for one plugin.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct StoredEntry {
    #[serde(default = "default_true")]
    enabled: bool,
    #[serde(default = "empty_object")]
    config: Value,
    #[serde(default = "default_source")]
    source: String,
}

impl StoredEntry {
    fn new_default() -> Self {
        Self {
            enabled: true,
            config: Value::Object(Map::new()),
            source: default_source(),
        }
    }

    fn sanitized(mut self) -> Self {
        if !self.config.is_object() {
            self.config = Value::Object(Map::new());
        }
        if !is_valid_source(&self.source) {
            self.source = default_source();
        }
        self
    }
}

struct RegistryState {
    entries: BTreeMap<String, StoredEntry>,
    logs: HashMap<String, LogBuffer>,
}

/// Registry over a plugin root directory and the `"plugins"` settings entry of
/// a `worldbase_memory::Store`.
pub struct PluginRegistry {
    store: Arc<Store>,
    root: PathBuf,
    state: Mutex<RegistryState>,
    write_lock: Mutex<()>,
}

impl PluginRegistry {
    /// Create the plugin root if needed, then load persisted state from the
    /// store's `"plugins"` setting.
    pub fn new(store: Arc<Store>, root: PathBuf) -> PluginResult<Self> {
        fs::create_dir_all(&root).map_err(|e| {
            PluginError::io(
                format!("failed to create plugin root {}", root.display()),
                e,
            )
        })?;
        let root = root.canonicalize().map_err(|e| {
            PluginError::io(
                format!("failed to resolve plugin root {}", root.display()),
                e,
            )
        })?;
        let entries = load_stored_entries(&store)?;
        Ok(Self {
            store,
            root,
            state: Mutex::new(RegistryState {
                entries,
                logs: HashMap::new(),
            }),
            write_lock: Mutex::new(()),
        })
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    /// Summaries of all installed plugins sorted by id. Directories whose
    /// `plugin.json` is missing/invalid are still listed with `error` set
    /// (using a valid directory name as id) so they can be inspected/deleted.
    pub fn list(&self) -> Vec<PluginSummary> {
        let state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let mut summaries = Vec::new();
        let Ok(read_dir) = fs::read_dir(&self.root) else {
            return Vec::new();
        };
        for entry in read_dir.flatten() {
            let Ok(name) = entry.file_name().into_string() else {
                continue;
            };
            if !is_valid_plugin_id(&name) {
                continue;
            }
            let dir = entry.path();
            let Ok(meta) = fs::symlink_metadata(&dir) else {
                continue;
            };
            if meta.file_type().is_symlink() || !meta.is_dir() {
                continue;
            }
            summaries.push(self.build_summary_from_dir(&name, &dir, &state));
        }
        // A tampered manifest could make two directories claim the same id;
        // keep the order stable and deterministic.
        summaries.sort_by(|a, b| a.id.cmp(&b.id).then_with(|| a.dir.cmp(&b.dir)));
        summaries
    }

    pub fn get(&self, id: &str) -> PluginResult<PluginDetail> {
        let dir = self.plugin_dir(id)?;
        let (manifest, raw) = load_manifest_pair(&dir, id)?;
        let scanned = scan_plugin_dir(&dir)?;
        if !scanned.iter().any(|(rel, _)| rel == &manifest.entry) {
            return Err(PluginError::new(
                PluginErrorCode::InvalidFile,
                format!(
                    "entry file \"{}\" not found in plugin directory",
                    manifest.entry
                ),
            ));
        }
        let mut files = Vec::new();
        let entry_content = read_text_file(&dir, &manifest.entry)?;
        let entry_size = entry_content.len();
        files.push(PluginFile {
            path: manifest.entry.clone(),
            content: entry_content,
            size: entry_size,
        });
        for (rel, abs) in &scanned {
            if rel == &manifest.entry {
                continue;
            }
            let content = fs::read_to_string(abs)
                .map_err(|e| PluginError::io(format!("failed to read \"{rel}\""), e))?;
            let size = content.len();
            files.push(PluginFile {
                path: rel.clone(),
                content,
                size,
            });
        }
        let state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let summary = summary_from_manifest(&manifest, &dir, &state);
        Ok(PluginDetail {
            summary,
            manifest: raw,
            files,
        })
    }

    pub fn exists(&self, id: &str) -> bool {
        self.plugin_dir(id).is_ok()
    }

    /// Enabled flag for an installed plugin (new plugins default to enabled).
    /// A missing plugin is reported as not enabled.
    pub fn is_enabled(&self, id: &str) -> bool {
        if self.plugin_dir(id).is_err() {
            return false;
        }
        let state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        state.entries.get(id).map(|e| e.enabled).unwrap_or(true)
    }

    pub fn save(
        &self,
        manifest: Value,
        files: BTreeMap<String, String>,
        source: Option<&str>,
    ) -> PluginResult<PluginSummary> {
        let parsed = PluginManifest::from_value(&manifest)?;
        if let Some(source) = source {
            if !is_valid_source(source) {
                return Err(PluginError::new(
                    PluginErrorCode::InvalidManifest,
                    format!(
                        "invalid source \"{source}\" (expected \"ai\", \"manual\" or \"import\")"
                    ),
                ));
            }
        }
        validate_files(&parsed, &files)?;

        let _write_guard = self.write_lock.lock().unwrap_or_else(|e| e.into_inner());

        // 1. Write into a staging directory under the root and validate by loading.
        let staging = self.root.join(format!(
            ".staging-{}-{}",
            parsed.id,
            crate::files::unique_suffix()
        ));
        fs::create_dir(&staging)
            .map_err(|e| PluginError::io("failed to create plugin staging directory", e))?;
        let staging_result: PluginResult<()> = (|| {
            write_plugin_files(&staging, &parsed, &files)?;
            let host = PluginHost::load_dir(&staging, &parsed)?;
            let missing = missing_hooks(&parsed, host.as_ref());
            if !missing.is_empty() {
                return Err(PluginError::new(
                    PluginErrorCode::MissingHook,
                    missing.join("; "),
                ));
            }
            Ok(())
        })();
        if let Err(err) = staging_result {
            let _ = fs::remove_dir_all(&staging);
            return Err(err);
        }

        // 2. Swap the validated directory into place with backup/rollback.
        let target = self.root.join(&parsed.id);
        let backup = self.root.join(format!(
            ".backup-{}-{}",
            parsed.id,
            crate::files::unique_suffix()
        ));
        let had_old = match fs::symlink_metadata(&target) {
            Ok(meta) => {
                if meta.file_type().is_symlink() || !meta.is_dir() {
                    let _ = fs::remove_dir_all(&staging);
                    return Err(PluginError::new(
                        PluginErrorCode::InvalidFile,
                        format!(
                            "existing plugin path is not a regular directory: {}",
                            target.display()
                        ),
                    ));
                }
                if let Err(e) = fs::rename(&target, &backup) {
                    let _ = fs::remove_dir_all(&staging);
                    return Err(PluginError::io(
                        "failed to move existing plugin directory aside",
                        e,
                    ));
                }
                true
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => false,
            Err(e) => {
                let _ = fs::remove_dir_all(&staging);
                return Err(PluginError::io(
                    "failed to inspect existing plugin directory",
                    e,
                ));
            }
        };
        if let Err(e) = fs::rename(&staging, &target) {
            if had_old {
                let _ = fs::rename(&backup, &target);
            }
            let _ = fs::remove_dir_all(&staging);
            return Err(PluginError::io("failed to install plugin directory", e));
        }
        if had_old {
            let _ = fs::remove_dir_all(&backup);
        }

        // 3. Update persisted state (preserving enabled/config when replacing).
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let existing = state.entries.get(&parsed.id).cloned();
        let entry = StoredEntry {
            enabled: existing.as_ref().map(|e| e.enabled).unwrap_or(true),
            config: existing
                .as_ref()
                .map(|e| e.config.clone())
                .filter(|c| c.is_object())
                .unwrap_or_else(empty_object),
            source: match source {
                Some(source) => source.to_string(),
                None => existing
                    .as_ref()
                    .map(|e| e.source.clone())
                    .filter(|s| is_valid_source(s))
                    .unwrap_or_else(default_source),
            },
        };
        state.entries.insert(parsed.id.clone(), entry);
        let summary = summary_from_manifest(&parsed, &target, &state);
        self.persist_state(&state)?;
        Ok(summary)
    }

    pub fn delete(&self, id: &str) -> PluginResult<()> {
        let _write_guard = self.write_lock.lock().unwrap_or_else(|e| e.into_inner());
        let dir = self.plugin_dir(id)?;
        let canon = dir
            .canonicalize()
            .map_err(|e| PluginError::io(format!("failed to resolve plugin \"{id}\""), e))?;
        if canon.parent() != Some(self.root.as_path()) {
            return Err(PluginError::new(
                PluginErrorCode::InvalidFile,
                "refusing to delete a directory outside the plugin root",
            ));
        }
        fs::remove_dir_all(&canon)
            .map_err(|e| PluginError::io(format!("failed to delete plugin \"{id}\""), e))?;
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        state.entries.remove(id);
        state.logs.remove(id);
        self.persist_state(&state)?;
        Ok(())
    }

    pub fn set_enabled(&self, id: &str, enabled: bool) -> PluginResult<PluginSummary> {
        let _write_guard = self.write_lock.lock().unwrap_or_else(|e| e.into_inner());
        let dir = self.plugin_dir(id)?;
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let entry = state
            .entries
            .entry(id.to_string())
            .or_insert_with(StoredEntry::new_default);
        entry.enabled = enabled;
        let summary = self.build_summary_from_dir(id, &dir, &state);
        self.persist_state(&state)?;
        Ok(summary)
    }

    pub fn set_config(&self, id: &str, config: Value) -> PluginResult<PluginSummary> {
        let _write_guard = self.write_lock.lock().unwrap_or_else(|e| e.into_inner());
        let dir = self.plugin_dir(id)?;
        let (manifest, _raw) = load_manifest_pair(&dir, id)?;
        let normalized = apply_config_strict(manifest.config_schema.as_ref(), &config)?;
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let entry = state
            .entries
            .entry(id.to_string())
            .or_insert_with(StoredEntry::new_default);
        entry.config = normalized;
        let summary = summary_from_manifest(&manifest, &dir, &state);
        self.persist_state(&state)?;
        Ok(summary)
    }

    pub fn get_config(&self, id: &str) -> PluginResult<Value> {
        let dir = self.plugin_dir(id)?;
        let (manifest, _raw) = load_manifest_pair(&dir, id)?;
        let saved = {
            let state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            state
                .entries
                .get(id)
                .map(|e| e.config.clone())
                .filter(|v| v.is_object())
                .unwrap_or_else(empty_object)
        };
        apply_config_strict(manifest.config_schema.as_ref(), &saved)
    }

    pub fn logs(&self, id: &str) -> PluginResult<Vec<PluginLogEntry>> {
        self.plugin_dir(id)?;
        let state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let entries = state
            .logs
            .get(id)
            .and_then(|buffer| buffer.lock().ok().map(|b| b.iter().cloned().collect()))
            .unwrap_or_default();
        Ok(entries)
    }

    /// Offline self-check: load the plugin, check required hooks and run
    /// `chat_build_request` / `models_list` against the sample context without
    /// touching the network.
    pub fn test_offline(&self, id: &str) -> PluginResult<PluginTestResult> {
        let dir = self.plugin_dir(id)?;
        let (manifest, _raw) = match load_manifest_pair(&dir, id) {
            Ok(pair) => pair,
            Err(err) => {
                let message = err.to_string();
                return Ok(PluginTestResult {
                    ok: false,
                    checks: vec![PluginCheck {
                        name: "manifest".into(),
                        ok: false,
                        message: Some(message.clone()),
                    }],
                    errors: vec![message],
                    reply: None,
                    usage: None,
                });
            }
        };
        let logs = self.log_sink_for(id);
        let host = match PluginHost::load_dir_with_sink(&dir, &manifest, logs) {
            Ok(host) => host,
            Err(err) => {
                let message = err.to_string();
                return Ok(PluginTestResult {
                    ok: false,
                    checks: vec![PluginCheck {
                        name: "load".into(),
                        ok: false,
                        message: Some(message.clone()),
                    }],
                    errors: vec![message],
                    reply: None,
                    usage: None,
                });
            }
        };

        let mut checks = vec![PluginCheck {
            name: "load".into(),
            ok: true,
            message: None,
        }];
        let mut errors = Vec::new();

        let missing = missing_hooks(&manifest, host.as_ref());
        if missing.is_empty() {
            checks.push(PluginCheck {
                name: "hooks".into(),
                ok: true,
                message: None,
            });
        } else {
            let message = missing.join("; ");
            errors.push(format!("hooks: {message}"));
            checks.push(PluginCheck {
                name: "hooks".into(),
                ok: false,
                message: Some(message),
            });
        }

        let saved = {
            let state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            state
                .entries
                .get(id)
                .map(|e| e.config.clone())
                .unwrap_or(Value::Null)
        };
        let config = apply_config_lenient(manifest.config_schema.as_ref(), &saved);
        let provider = sample_provider();

        if manifest.has_capability(CAPABILITY_PROVIDER_CHAT) {
            let ctx = sample_chat_ctx(&provider, &config);
            checks.push(run_request_spec_check(
                host.as_ref(),
                "chat_build_request",
                ctx,
                &mut errors,
            ));
        }
        if manifest.has_capability(CAPABILITY_PROVIDER_MODELS) {
            let ctx = sample_models_ctx(&provider, &config);
            checks.push(run_request_spec_check(
                host.as_ref(),
                "models_list",
                ctx,
                &mut errors,
            ));
        }

        let ok = errors.is_empty() && checks.iter().all(|c| c.ok);
        Ok(PluginTestResult {
            ok,
            checks,
            errors,
            reply: None,
            usage: None,
        })
    }

    /// Static + load validation of an arbitrary manifest and files map without
    /// installing anything or leaving temporary directories behind.
    pub fn validate_package(
        manifest: &Value,
        files: &BTreeMap<String, String>,
    ) -> PluginValidation {
        let parsed = match PluginManifest::from_value(manifest) {
            Ok(parsed) => parsed,
            Err(err) => {
                return PluginValidation {
                    ok: false,
                    errors: vec![err.to_string()],
                };
            }
        };
        if let Err(err) = validate_files(&parsed, files) {
            return PluginValidation {
                ok: false,
                errors: vec![err.to_string()],
            };
        }
        let temp = match TempPluginDir::create("worldbase-plugin-validate") {
            Ok(temp) => temp,
            Err(err) => {
                return PluginValidation {
                    ok: false,
                    errors: vec![err.to_string()],
                };
            }
        };
        if let Err(err) = write_plugin_files(temp.path(), &parsed, files) {
            return PluginValidation {
                ok: false,
                errors: vec![err.to_string()],
            };
        }
        let host = match PluginHost::load_dir(temp.path(), &parsed) {
            Ok(host) => host,
            Err(err) => {
                return PluginValidation {
                    ok: false,
                    errors: vec![err.to_string()],
                };
            }
        };
        let missing = missing_hooks(&parsed, host.as_ref());
        if !missing.is_empty() {
            return PluginValidation {
                ok: false,
                errors: missing
                    .into_iter()
                    .map(|m| format!("missing_hook: {m}"))
                    .collect(),
            };
        }
        PluginValidation {
            ok: true,
            errors: Vec::new(),
        }
    }

    /// Load an enabled `provider.chat` plugin runtime.
    pub fn provider_plugin(&self, id: &str) -> PluginResult<ProviderPlugin> {
        self.provider_plugin_with_capability(id, CAPABILITY_PROVIDER_CHAT)
    }

    /// Load an enabled `provider.models` plugin runtime.
    pub fn models_plugin(&self, id: &str) -> PluginResult<ProviderPlugin> {
        self.provider_plugin_with_capability(id, CAPABILITY_PROVIDER_MODELS)
    }

    /// All enabled, loadable `provider.chat` plugins sorted by id, used by
    /// protocol detection. Load failures are skipped.
    pub fn provider_plugins_for_detection(&self) -> Vec<ProviderPlugin> {
        let mut ids: Vec<String> = match fs::read_dir(&self.root) {
            Ok(read_dir) => read_dir
                .flatten()
                .filter_map(|entry| {
                    let name = entry.file_name().into_string().ok()?;
                    if !is_valid_plugin_id(&name) {
                        return None;
                    }
                    let meta = fs::symlink_metadata(entry.path()).ok()?;
                    if meta.file_type().is_symlink() || !meta.is_dir() {
                        return None;
                    }
                    Some(name)
                })
                .collect(),
            Err(_) => return Vec::new(),
        };
        ids.sort();
        ids.into_iter()
            .filter_map(|id| {
                self.provider_plugin_with_capability(&id, CAPABILITY_PROVIDER_CHAT)
                    .ok()
            })
            .collect()
    }

    // -----------------------------------------------------------------------
    // internals
    // -----------------------------------------------------------------------

    fn provider_plugin_with_capability(
        &self,
        id: &str,
        capability: &str,
    ) -> PluginResult<ProviderPlugin> {
        let dir = self.plugin_dir(id)?;
        let (manifest, _raw) = load_manifest_pair(&dir, id)?;
        if manifest.kind != SUPPORTED_KIND_PROVIDER {
            return Err(PluginError::new(
                PluginErrorCode::Unsupported,
                format!(
                    "plugin \"{id}\" is not a provider plugin (kind \"{}\")",
                    manifest.kind
                ),
            ));
        }
        if !manifest.has_capability(capability) {
            return Err(PluginError::new(
                PluginErrorCode::Unsupported,
                format!("plugin \"{id}\" does not support capability \"{capability}\""),
            ));
        }
        let (enabled, saved, logs) = {
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            let enabled = state.entries.get(id).map(|e| e.enabled).unwrap_or(true);
            let saved = state
                .entries
                .get(id)
                .map(|e| e.config.clone())
                .filter(|v| v.is_object())
                .unwrap_or_else(empty_object);
            let logs = state
                .logs
                .entry(id.to_string())
                .or_insert_with(|| Arc::new(Mutex::new(VecDeque::new())))
                .clone();
            (enabled, saved, logs)
        };
        if !enabled {
            return Err(PluginError::new(
                PluginErrorCode::Disabled,
                format!("plugin \"{id}\" is disabled"),
            ));
        }
        let host = PluginHost::load_dir_with_sink(&dir, &manifest, logs)?;
        let config = apply_config_lenient(manifest.config_schema.as_ref(), &saved);
        Ok(ProviderPlugin {
            id: id.to_string(),
            dir,
            manifest,
            config,
            host,
        })
    }

    fn plugin_dir(&self, id: &str) -> PluginResult<PathBuf> {
        if !is_valid_plugin_id(id) {
            return Err(PluginError::new(
                PluginErrorCode::NotFound,
                format!("plugin \"{id}\" was not found"),
            ));
        }
        let dir = self.root.join(id);
        match fs::symlink_metadata(&dir) {
            Ok(meta) => {
                if meta.file_type().is_symlink() {
                    return Err(PluginError::new(
                        PluginErrorCode::InvalidFile,
                        format!("plugin directory \"{id}\" must not be a symlink"),
                    ));
                }
                if !meta.is_dir() {
                    return Err(PluginError::new(
                        PluginErrorCode::NotFound,
                        format!("plugin \"{id}\" was not found"),
                    ));
                }
                Ok(dir)
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Err(PluginError::new(
                PluginErrorCode::NotFound,
                format!("plugin \"{id}\" was not found"),
            )),
            Err(e) => Err(PluginError::io(
                format!("failed to inspect plugin \"{id}\""),
                e,
            )),
        }
    }

    fn build_summary_from_dir(&self, id: &str, dir: &Path, state: &RegistryState) -> PluginSummary {
        match read_manifest_value(dir) {
            Ok(raw) => match PluginManifest::from_value(&raw) {
                Ok(manifest) => {
                    if manifest.id != id {
                        let message = format!(
                            "plugin.json id \"{}\" does not match directory name \"{id}\"",
                            manifest.id
                        );
                        self.corrupt_summary(id, dir, Some(&raw), message, state)
                    } else {
                        summary_from_manifest(&manifest, dir, state)
                    }
                }
                Err(err) => self.corrupt_summary(id, dir, Some(&raw), err.to_string(), state),
            },
            Err(message) => self.corrupt_summary(id, dir, None, message, state),
        }
    }

    fn corrupt_summary(
        &self,
        id: &str,
        dir: &Path,
        raw: Option<&Value>,
        error: String,
        state: &RegistryState,
    ) -> PluginSummary {
        let obj = raw.and_then(Value::as_object);
        let get_str = |key: &str| {
            obj.and_then(|o| o.get(key))
                .and_then(Value::as_str)
                .map(str::to_string)
        };
        let name = get_str("name")
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| id.to_string());
        let version = get_str("version").unwrap_or_default();
        let description = get_str("description").unwrap_or_default();
        let kind = get_str("kind").unwrap_or_default();
        let capabilities = obj
            .and_then(|o| o.get("capabilities"))
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(|v| v.as_str())
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default();
        let lua_api_version = obj
            .and_then(|o| o.get("luaApiVersion"))
            .and_then(Value::as_u64)
            .map(|v| v.min(u32::MAX as u64) as u32)
            .unwrap_or(0);
        let config_schema = obj
            .and_then(|o| o.get("configSchema"))
            .filter(|v| v.is_object())
            .cloned();
        let entry = state.entries.get(id);
        let enabled = entry.map(|e| e.enabled).unwrap_or(true);
        let source = entry
            .map(|e| e.source.clone())
            .unwrap_or_else(default_source);
        PluginSummary {
            id: id.to_string(),
            name,
            version,
            description,
            kind,
            capabilities,
            lua_api_version,
            enabled,
            source,
            config_schema,
            config: empty_object(),
            dir: dir.to_string_lossy().into_owned(),
            error: Some(error),
        }
    }

    fn log_sink_for(&self, id: &str) -> LogBuffer {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        state
            .logs
            .entry(id.to_string())
            .or_insert_with(|| Arc::new(Mutex::new(VecDeque::new())))
            .clone()
    }

    fn persist_state(&self, state: &RegistryState) -> PluginResult<()> {
        let value = serde_json::to_value(&state.entries).map_err(|e| {
            PluginError::new(
                PluginErrorCode::IoError,
                format!("failed to serialize plugin settings: {e}"),
            )
        })?;
        self.store
            .set_setting(SETTINGS_KEY, &value)
            .map_err(|e| PluginError::io("failed to persist plugin settings", e))
    }
}

fn load_stored_entries(store: &Store) -> PluginResult<BTreeMap<String, StoredEntry>> {
    let raw = store
        .get_setting(SETTINGS_KEY)
        .map_err(|e| PluginError::io("failed to read plugin settings", e))?;
    let Some(raw) = raw else {
        return Ok(BTreeMap::new());
    };
    let Value::Object(map) = raw else {
        return Ok(BTreeMap::new());
    };
    let mut entries = BTreeMap::new();
    for (id, value) in map {
        if !is_valid_plugin_id(&id) {
            continue;
        }
        if let Ok(entry) = serde_json::from_value::<StoredEntry>(value) {
            entries.insert(id, entry.sanitized());
        }
    }
    Ok(entries)
}

/// Read and sanity-check `plugin.json` from a plugin directory.
fn read_manifest_value(dir: &Path) -> Result<Value, String> {
    let path = dir.join("plugin.json");
    let meta = fs::symlink_metadata(&path)
        .map_err(|e| format!("plugin.json is missing or unreadable: {e}"))?;
    if meta.file_type().is_symlink() {
        return Err("plugin.json must not be a symlink".into());
    }
    if !meta.is_file() {
        return Err("plugin.json is not a regular file".into());
    }
    if meta.len() as usize > crate::files::MAX_FILE_BYTES {
        return Err("plugin.json is too large".into());
    }
    let text = fs::read_to_string(&path).map_err(|e| format!("failed to read plugin.json: {e}"))?;
    serde_json::from_str(&text).map_err(|e| format!("plugin.json is not valid JSON: {e}"))
}

fn load_manifest_pair(dir: &Path, expected_id: &str) -> PluginResult<(PluginManifest, Value)> {
    let raw = read_manifest_value(dir)
        .map_err(|message| PluginError::new(PluginErrorCode::InvalidManifest, message))?;
    let manifest = PluginManifest::from_value(&raw)?;
    if manifest.id != expected_id {
        return Err(PluginError::new(
            PluginErrorCode::InvalidManifest,
            format!(
                "plugin.json id \"{}\" does not match directory name \"{expected_id}\"",
                manifest.id
            ),
        ));
    }
    Ok((manifest, raw))
}

fn summary_from_manifest(
    manifest: &PluginManifest,
    dir: &Path,
    state: &RegistryState,
) -> PluginSummary {
    let entry = state.entries.get(&manifest.id);
    let enabled = entry.map(|e| e.enabled).unwrap_or(true);
    let source = entry
        .map(|e| e.source.clone())
        .unwrap_or_else(default_source);
    let saved = entry.map(|e| e.config.clone()).unwrap_or(Value::Null);
    let config = apply_config_lenient(manifest.config_schema.as_ref(), &saved);
    PluginSummary {
        id: manifest.id.clone(),
        name: manifest.name.clone(),
        version: manifest.version.clone(),
        description: manifest.description.clone(),
        kind: manifest.kind.clone(),
        capabilities: manifest.capabilities.clone(),
        lua_api_version: manifest.lua_api_version,
        enabled,
        source,
        config_schema: manifest.config_schema.clone(),
        config,
        dir: dir.to_string_lossy().into_owned(),
        error: None,
    }
}

fn run_request_spec_check(
    host: &PluginHost,
    hook: &str,
    ctx: Value,
    errors: &mut Vec<String>,
) -> PluginCheck {
    let result = host
        .call_sync(hook, vec![ctx], DEFAULT_TIMEOUT)
        .and_then(|spec| validate_request_spec(&spec).map(|_| ()));
    match result {
        Ok(()) => PluginCheck {
            name: hook.to_string(),
            ok: true,
            message: None,
        },
        Err(err) => {
            let message = err.to_string();
            errors.push(format!("{hook}: {message}"));
            PluginCheck {
                name: hook.to_string(),
                ok: false,
                message: Some(message),
            }
        }
    }
}
