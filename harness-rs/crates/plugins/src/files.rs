use crate::manifest::PluginManifest;
use crate::{PluginError, PluginErrorCode, PluginResult};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

/// Maximum number of source files in one plugin (the `files` map; `plugin.json`
/// written alongside them is not counted).
pub const MAX_FILES_PER_PLUGIN: usize = 64;
/// Maximum size of one plugin source file (and of `plugin.json` on disk).
pub const MAX_FILE_BYTES: usize = 256 * 1024;
/// Maximum total size of the source files of one plugin.
pub const MAX_PLUGIN_BYTES: usize = 1024 * 1024;

const ALLOWED_EXTENSIONS: [&str; 4] = ["lua", "json", "md", "txt"];

pub fn allowed_extensions_description() -> &'static str {
    ".lua, .json, .md, .txt"
}

/// Returns true when the path ends with one of the allowed text extensions.
pub fn is_supported_plugin_file(path: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or(path);
    match name.rsplit_once('.') {
        Some((stem, ext)) if !stem.is_empty() => ALLOWED_EXTENSIONS.contains(&ext),
        _ => false,
    }
}

/// Validate a plugin-relative path: `/` separators only, no leading/trailing
/// slash, no empty, `.`, `..` or hidden segments, no backslash, no control
/// characters, and an allowed text extension.
pub fn validate_plugin_file_path(path: &str) -> Result<(), String> {
    validate_relative_path(path)?;
    if !is_supported_plugin_file(path) {
        return Err(format!(
            "file extension is not allowed (allowed: {})",
            allowed_extensions_description()
        ));
    }
    Ok(())
}

/// Validate a plugin-relative path without checking its extension.
pub(crate) fn validate_relative_path(path: &str) -> Result<(), String> {
    if path.is_empty() {
        return Err("path must not be empty".into());
    }
    if path.len() > 512 {
        return Err("path is too long".into());
    }
    if path.starts_with('/') {
        return Err("path must be relative".into());
    }
    if path.ends_with('/') {
        return Err("path must not end with '/'".into());
    }
    if path.contains('\\') {
        return Err("path must use '/' separators".into());
    }
    if path.chars().any(|c| c == '\0' || c.is_control()) {
        return Err("path contains control characters".into());
    }
    for segment in path.split('/') {
        if segment.is_empty() {
            return Err("path contains an empty segment".into());
        }
        if segment == "." || segment == ".." {
            return Err("path must not contain '.' or '..' segments".into());
        }
        if segment.starts_with('.') {
            return Err("hidden path segments are not allowed".into());
        }
    }
    Ok(())
}

/// Validate the `files` map of a package against manifest and size limits.
pub(crate) fn validate_files(
    manifest: &PluginManifest,
    files: &BTreeMap<String, String>,
) -> PluginResult<()> {
    if files.len() > MAX_FILES_PER_PLUGIN {
        return Err(PluginError::new(
            PluginErrorCode::InvalidFile,
            format!(
                "too many files: {} (max {} per plugin)",
                files.len(),
                MAX_FILES_PER_PLUGIN
            ),
        ));
    }
    let mut total = 0usize;
    for (path, content) in files {
        if path == "plugin.json" {
            return Err(PluginError::new(
                PluginErrorCode::InvalidFile,
                "plugin.json is reserved and must not be included in files",
            ));
        }
        validate_plugin_file_path(path).map_err(|e| {
            PluginError::new(
                PluginErrorCode::InvalidFile,
                format!("invalid file path \"{path}\": {e}"),
            )
        })?;
        let bytes = content.len();
        if bytes > MAX_FILE_BYTES {
            return Err(PluginError::new(
                PluginErrorCode::InvalidFile,
                format!("file \"{path}\" is too large ({bytes} bytes, max {MAX_FILE_BYTES})"),
            ));
        }
        total = total.saturating_add(bytes);
        if total > MAX_PLUGIN_BYTES {
            return Err(PluginError::new(
                PluginErrorCode::InvalidFile,
                format!("plugin files exceed the total size limit ({total} bytes, max {MAX_PLUGIN_BYTES})"),
            ));
        }
    }
    if !files.contains_key(&manifest.entry) {
        return Err(PluginError::new(
            PluginErrorCode::InvalidFile,
            format!("entry file \"{}\" must be present in files", manifest.entry),
        ));
    }
    Ok(())
}

/// Scan and validate a plugin directory on disk, returning `(relative_path,
/// absolute_path)` for every source file except `plugin.json`, sorted by path.
/// Rejects any symlink (directory, subdirectory or file) and enforces the same
/// path/extension/size rules as `save`.
pub(crate) fn scan_plugin_dir(dir: &Path) -> PluginResult<Vec<(String, PathBuf)>> {
    let meta = fs::symlink_metadata(dir).map_err(|e| {
        PluginError::io(
            format!("failed to inspect plugin directory {}", dir.display()),
            e,
        )
    })?;
    if meta.file_type().is_symlink() {
        return Err(PluginError::new(
            PluginErrorCode::InvalidFile,
            "plugin directory must not be a symlink",
        ));
    }
    if !meta.is_dir() {
        return Err(PluginError::new(
            PluginErrorCode::InvalidFile,
            "plugin path is not a directory",
        ));
    }

    let mut files: Vec<(String, PathBuf)> = Vec::new();
    let mut total = 0usize;
    let mut stack: Vec<(String, PathBuf)> = vec![(String::new(), dir.to_path_buf())];
    while let Some((prefix, abs_dir)) = stack.pop() {
        let read_dir = fs::read_dir(&abs_dir)
            .map_err(|e| PluginError::io(format!("failed to read {}", abs_dir.display()), e))?;
        for entry in read_dir {
            let entry = entry
                .map_err(|e| PluginError::io(format!("failed to read {}", abs_dir.display()), e))?;
            let name = entry.file_name().into_string().map_err(|_| {
                PluginError::new(
                    PluginErrorCode::InvalidFile,
                    format!("non-UTF-8 file name in {}", abs_dir.display()),
                )
            })?;
            let rel = if prefix.is_empty() {
                name.clone()
            } else {
                format!("{prefix}/{name}")
            };
            let abs = entry.path();
            let meta = fs::symlink_metadata(&abs)
                .map_err(|e| PluginError::io(format!("failed to inspect {rel}"), e))?;
            let file_type = meta.file_type();
            if file_type.is_symlink() {
                return Err(PluginError::new(
                    PluginErrorCode::InvalidFile,
                    format!("symlinks are not allowed in plugin directories: {rel}"),
                ));
            }
            if file_type.is_dir() {
                validate_relative_path(&rel).map_err(|e| {
                    PluginError::new(
                        PluginErrorCode::InvalidFile,
                        format!("invalid directory \"{rel}\": {e}"),
                    )
                })?;
                stack.push((rel, abs));
            } else if file_type.is_file() {
                if rel == "plugin.json" {
                    if meta.len() as usize > MAX_FILE_BYTES {
                        return Err(PluginError::new(
                            PluginErrorCode::InvalidFile,
                            format!("plugin.json is too large (max {MAX_FILE_BYTES} bytes)"),
                        ));
                    }
                    continue;
                }
                validate_plugin_file_path(&rel).map_err(|e| {
                    PluginError::new(
                        PluginErrorCode::InvalidFile,
                        format!("invalid file \"{rel}\": {e}"),
                    )
                })?;
                let size = meta.len() as usize;
                if size > MAX_FILE_BYTES {
                    return Err(PluginError::new(
                        PluginErrorCode::InvalidFile,
                        format!("file \"{rel}\" is too large ({size} bytes, max {MAX_FILE_BYTES})"),
                    ));
                }
                total = total.saturating_add(size);
                if total > MAX_PLUGIN_BYTES {
                    return Err(PluginError::new(
                        PluginErrorCode::InvalidFile,
                        format!("plugin files exceed the total size limit (max {MAX_PLUGIN_BYTES} bytes)"),
                    ));
                }
                if files.len() >= MAX_FILES_PER_PLUGIN {
                    return Err(PluginError::new(
                        PluginErrorCode::InvalidFile,
                        format!("too many files in plugin directory (max {MAX_FILES_PER_PLUGIN})"),
                    ));
                }
                files.push((rel, abs));
            } else {
                return Err(PluginError::new(
                    PluginErrorCode::InvalidFile,
                    format!("unsupported file type in plugin directory: {rel}"),
                ));
            }
        }
    }
    files.sort_by(|a, b| a.0.cmp(&b.0));
    Ok(files)
}

/// Read a text source file from a plugin directory with a size cap.
pub(crate) fn read_text_file(dir: &Path, rel: &str) -> PluginResult<String> {
    let path = dir.join(rel);
    let meta = fs::symlink_metadata(&path).map_err(|e| {
        PluginError::new(
            PluginErrorCode::InvalidFile,
            format!("failed to inspect \"{rel}\": {e}"),
        )
    })?;
    if meta.file_type().is_symlink() {
        return Err(PluginError::new(
            PluginErrorCode::InvalidFile,
            format!("symlinks are not allowed: {rel}"),
        ));
    }
    if !meta.is_file() {
        return Err(PluginError::new(
            PluginErrorCode::InvalidFile,
            format!("file \"{rel}\" is missing"),
        ));
    }
    if meta.len() as usize > MAX_FILE_BYTES {
        return Err(PluginError::new(
            PluginErrorCode::InvalidFile,
            format!("file \"{rel}\" is too large (max {MAX_FILE_BYTES} bytes)"),
        ));
    }
    fs::read_to_string(&path).map_err(|e| {
        PluginError::new(
            PluginErrorCode::InvalidFile,
            format!("failed to read \"{rel}\": {e}"),
        )
    })
}

/// Write `plugin.json` (pretty, normalized manifest) plus all source files
/// into `dir` (a staging or temporary directory).
pub(crate) fn write_plugin_files(
    dir: &Path,
    manifest: &PluginManifest,
    files: &BTreeMap<String, String>,
) -> PluginResult<()> {
    let manifest_json = serde_json::to_string_pretty(&manifest.to_value()).map_err(|e| {
        PluginError::new(
            PluginErrorCode::InvalidManifest,
            format!("failed to serialize manifest: {e}"),
        )
    })?;
    fs::write(dir.join("plugin.json"), format!("{manifest_json}\n"))
        .map_err(|e| PluginError::io("failed to write plugin.json", e))?;
    for (rel, content) in files {
        let path = dir.join(rel);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|e| {
                PluginError::io(format!("failed to create directory for \"{rel}\""), e)
            })?;
        }
        fs::write(&path, content)
            .map_err(|e| PluginError::io(format!("failed to write \"{rel}\""), e))?;
    }
    Ok(())
}

/// RAII temporary directory that is removed on drop.
pub(crate) struct TempPluginDir {
    path: PathBuf,
}

impl TempPluginDir {
    pub(crate) fn create(prefix: &str) -> PluginResult<Self> {
        let base = std::env::temp_dir();
        for _ in 0..10 {
            let path = base.join(format!(
                "{prefix}-{}-{}",
                std::process::id(),
                unique_suffix()
            ));
            match fs::create_dir(&path) {
                Ok(()) => return Ok(Self { path }),
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(e) => {
                    return Err(PluginError::io(
                        format!("failed to create temporary directory in {}", base.display()),
                        e,
                    ));
                }
            }
        }
        Err(PluginError::new(
            PluginErrorCode::IoError,
            "failed to create a unique temporary directory",
        ))
    }

    pub(crate) fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempPluginDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

/// Process-unique, monotonically increasing suffix for staging/backup/temp names.
pub(crate) fn unique_suffix() -> String {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let n = COUNTER.fetch_add(1, Ordering::Relaxed);
    format!("{nanos:x}-{n:x}")
}
