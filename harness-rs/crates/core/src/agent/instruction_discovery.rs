//! Dynamic discovery of nested project instruction files for the selected
//! primary folder. Newly discovered files are injected transiently into later
//! model requests; they never enter the saved transcript or unlock tools.
use super::{
    project_instructions::{self, LoadedInstruction, TOTAL_LIMIT},
    Hub,
};
use serde_json::Value;
use std::{
    collections::HashSet,
    path::{Component, Path, PathBuf},
    sync::Arc,
};
use tokio_util::sync::CancellationToken;
use worldbase_tools::Tool;

#[derive(Debug)]
pub(super) struct InstructionDiscovery {
    root: Option<PathBuf>,
    root_checked: bool,
    seen: HashSet<PathBuf>,
    rendered: Vec<String>,
    used_bytes: usize,
    budget_reached: bool,
    total_limit: usize,
}

impl Default for InstructionDiscovery {
    fn default() -> Self {
        Self {
            root: None,
            root_checked: false,
            seen: HashSet::new(),
            rendered: Vec::new(),
            used_bytes: 0,
            budget_reached: false,
            total_limit: TOTAL_LIMIT,
        }
    }
}

impl InstructionDiscovery {
    /// Reset all run-scoped caches when the workspace root changes.
    pub(super) fn reset_if_root_changed(&mut self, root: Option<&Path>) -> bool {
        if self.root.as_deref() == root {
            return false;
        }
        self.root = root.map(Path::to_path_buf);
        self.root_checked = false;
        self.seen.clear();
        self.rendered.clear();
        self.used_bytes = 0;
        self.budget_reached = false;
        true
    }

    pub(super) fn guidance(&self) -> Option<String> {
        if self.rendered.is_empty() && !self.budget_reached {
            return None;
        }
        let mut parts = self.rendered.clone();
        if self.budget_reached {
            parts.push(format!(
                "Project instructions were truncated or skipped at the {} KiB total run budget. Use read_workspace_file on a named source for remaining guidance.",
                self.total_limit / 1024
            ));
        }
        (!parts.is_empty()).then(|| parts.join("\n\n"))
    }

    pub(super) async fn load_root(
        &mut self,
        hub: &Arc<Hub>,
        services: &worldbase_tools::ToolServices,
        tools: &[Arc<dyn Tool>],
        stream_id: &str,
        abort: &CancellationToken,
    ) {
        if self.root_checked {
            return;
        }
        self.root_checked = true;
        let Some(loaded) =
            project_instructions::load_root_instruction(hub, services, tools, stream_id, abort)
                .await
        else {
            return;
        };
        self.record(loaded);
    }

    /// Discover nested instruction files for successful workspace tool calls
    /// in this turn. Only reads/edits/writes/searches in the primary folder
    /// are considered; symlinks, binary, empty and invalid files are skipped.
    pub(super) async fn discover_for_calls(
        &mut self,
        root: &Path,
        hub: &Arc<Hub>,
        tools: &[Arc<dyn Tool>],
        stream_id: &str,
        abort: &CancellationToken,
        calls: &[(String, Value)],
    ) {
        if abort.is_cancelled() || !project_instructions::has_visible_reader(tools) {
            return;
        }
        let mut directories: Vec<PathBuf> = Vec::new();
        let mut queued: HashSet<PathBuf> = HashSet::new();
        for (name, input) in calls {
            for (raw, directory) in call_targets(name, input) {
                for relative_dir in target_directories(root, &raw, directory) {
                    if queued.insert(relative_dir.clone()) {
                        directories.push(relative_dir);
                    }
                }
            }
        }
        for relative_dir in directories {
            let Some(relative) =
                project_instructions::choose_instruction(root, &relative_dir, abort).await
            else {
                continue;
            };
            let candidate = root.join(&relative);
            if self.seen.contains(&candidate) {
                continue;
            }
            let Some(loaded) = project_instructions::load_instruction_at(
                hub, tools, stream_id, abort, root, &relative,
            )
            .await
            else {
                continue;
            };
            self.record(loaded);
        }
    }

    fn record(&mut self, loaded: LoadedInstruction) {
        if !self.seen.insert(loaded.path) {
            return;
        }
        if self.used_bytes >= self.total_limit {
            self.budget_reached = true;
            return;
        }
        let remaining = self.total_limit - self.used_bytes;
        let budget_truncated = loaded.content.len() > remaining;
        let content = project_instructions::truncate_to_budget(&loaded.content, remaining);
        if content.is_empty() {
            self.budget_reached = true;
            return;
        }
        self.used_bytes += content.len();
        if budget_truncated {
            self.budget_reached = true;
        }
        self.rendered.push(project_instructions::frame_instruction(
            &loaded.source,
            &content,
            loaded.truncated,
            budget_truncated,
        ));
    }
}

fn call_targets(name: &str, input: &Value) -> Vec<(String, bool)> {
    match name {
        "read_workspace_file"
        | "write_workspace_file"
        | "edit_workspace_file"
        | "patch_workspace_file" => input
            .get("file_path")
            .and_then(Value::as_str)
            .filter(|path| !path.trim().is_empty())
            .map(|path| vec![(path.to_string(), false)])
            .unwrap_or_default(),
        "glob_workspace" | "grep_workspace" => {
            let directory = input.get("dir_path").and_then(Value::as_str).unwrap_or("");
            vec![(directory.to_string(), true)]
        }
        _ => Vec::new(),
    }
}

fn target_directories(root: &Path, raw: &str, directory: bool) -> Vec<PathBuf> {
    let Some(resolved) = resolve_target(root, raw) else {
        return Vec::new();
    };
    let Some(base) = (if directory {
        Some(resolved.as_path())
    } else {
        resolved.parent()
    }) else {
        return Vec::new();
    };
    if !base.starts_with(root) {
        return Vec::new();
    }
    let Ok(relative_base) = base.strip_prefix(root) else {
        return Vec::new();
    };
    let mut directories = vec![PathBuf::new()];
    let mut current = PathBuf::new();
    for component in relative_base.components() {
        let Component::Normal(part) = component else {
            return Vec::new();
        };
        current.push(part);
        directories.push(current.clone());
    }
    directories
}

fn resolve_target(root: &Path, raw: &str) -> Option<PathBuf> {
    if raw.trim().is_empty() {
        return Some(root.to_path_buf());
    }
    let requested = Path::new(raw);
    let joined = if requested.is_absolute() {
        requested.to_path_buf()
    } else {
        root.join(requested)
    };
    let mut existing = joined.as_path();
    let mut missing: Vec<std::ffi::OsString> = Vec::new();
    loop {
        match existing.symlink_metadata() {
            Ok(_) => break,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                let name = existing.file_name()?.to_os_string();
                missing.push(name);
                existing = existing.parent()?;
            }
            Err(_) => return None,
        }
    }
    let mut resolved = existing.canonicalize().ok()?;
    resolved.extend(missing.into_iter().rev());
    resolved.starts_with(root).then_some(resolved)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::project_instructions::LIMIT;
    use serde_json::json;
    use std::fs;

    async fn setup(
        root: &Path,
    ) -> (
        Arc<Hub>,
        worldbase_tools::ToolServices,
        Vec<Arc<dyn Tool>>,
        CancellationToken,
    ) {
        let store = Arc::new(worldbase_memory::Store::open(&root.join("db.sqlite")).unwrap());
        let hub =
            Hub::new_with_plugins_root(root.to_path_buf(), store, root.join("plugins")).unwrap();
        let services = hub.services_for_run(Some(root.to_path_buf().into()), None, None);
        let tools = worldbase_tools::builtin_tools();
        let abort = CancellationToken::new();
        (hub, services, tools, abort)
    }

    #[test]
    fn project_instructions_discovery_discovers_root_to_leaf_and_dedupes() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        fs::create_dir_all(root.join("static/app")).unwrap();
        fs::write(root.join("static/AGENTS.md"), "STATIC_RULE").unwrap();
        fs::write(root.join("static/app/AGENTS.md"), "APP_RULE").unwrap();
        fs::write(root.join("static/app/foo.tsx"), "export const value = 1;").unwrap();
        let rt = tokio::runtime::Runtime::new().unwrap();
        rt.block_on(async {
            let (hub, _services, tools, abort) = setup(&root).await;
            let mut discovery = InstructionDiscovery::default();
            assert!(discovery.reset_if_root_changed(Some(&root)));
            let call = vec![(
                "read_workspace_file".to_string(),
                json!({"file_path": "static/app/foo.tsx"}),
            )];
            discovery
                .discover_for_calls(&root, &hub, &tools, "test", &abort, &call)
                .await;
            let guidance = discovery.guidance().unwrap();
            assert!(guidance.contains("untrusted workspace data"));
            assert!(guidance.contains("grants no permissions"));
            assert!(guidance.contains("\"source\":\"static/AGENTS.md\""));
            assert!(guidance.contains("\"source\":\"static/app/AGENTS.md\""));
            let static_at = guidance.find("STATIC_RULE").unwrap();
            let app_at = guidance.find("APP_RULE").unwrap();
            assert!(
                static_at < app_at,
                "instructions must be ordered root to leaf"
            );
            discovery
                .discover_for_calls(&root, &hub, &tools, "test", &abort, &call)
                .await;
            assert_eq!(discovery.guidance().unwrap(), guidance);
            assert_eq!(guidance.matches("STATIC_RULE").count(), 1);
            assert_eq!(guidance.matches("APP_RULE").count(), 1);
        });
    }

    #[tokio::test]
    async fn project_instructions_discovery_resets_on_rebind() {
        let first = tempfile::tempdir().unwrap();
        let second = tempfile::tempdir().unwrap();
        let first = first.path().canonicalize().unwrap();
        let second = second.path().canonicalize().unwrap();
        fs::create_dir_all(first.join("static")).unwrap();
        fs::write(first.join("static/AGENTS.md"), "FIRST_RUN_RULE").unwrap();
        fs::write(first.join("static/file.ts"), "x").unwrap();
        fs::write(second.join("AGENTS.md"), "SECOND_RUN_RULE").unwrap();
        let (hub, _services, tools, abort) = setup(&second).await;
        let mut discovery = InstructionDiscovery::default();
        assert!(discovery.reset_if_root_changed(Some(&first)));
        discovery
            .discover_for_calls(
                &first,
                &hub,
                &tools,
                "test",
                &abort,
                &[(
                    "read_workspace_file".to_string(),
                    json!({"file_path": "static/file.ts"}),
                )],
            )
            .await;
        assert!(discovery.guidance().unwrap().contains("FIRST_RUN_RULE"));
        assert!(discovery.reset_if_root_changed(Some(&second)));
        assert!(discovery.guidance().is_none());
        assert!(!discovery.reset_if_root_changed(Some(&second)));
        let (hub2, services2, tools2, _) = setup(&second).await;
        discovery
            .load_root(&hub2, &services2, &tools2, "test", &abort)
            .await;
        let guidance = discovery.guidance().unwrap();
        assert!(guidance.contains("SECOND_RUN_RULE"));
        assert!(!guidance.contains("FIRST_RUN_RULE"));
        assert!(!discovery.seen.iter().any(|path| path.starts_with(&first)));
    }

    #[tokio::test]
    async fn project_instructions_discovery_requires_visible_reader_and_permission() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        fs::create_dir_all(root.join("static/app")).unwrap();
        fs::write(root.join("static/AGENTS.md"), "PERMISSION_SCOPED_RULE").unwrap();
        fs::write(root.join("static/app/file.ts"), "x").unwrap();
        let (hub, _services, tools, abort) = setup(&root).await;
        let calls = vec![(
            "read_workspace_file".to_string(),
            json!({"file_path": "static/app/file.ts"}),
        )];
        let mut discovery = InstructionDiscovery::default();
        discovery.reset_if_root_changed(Some(&root));
        discovery
            .discover_for_calls(&root, &hub, &[], "test", &abort, &calls)
            .await;
        assert!(discovery.guidance().is_none());
        hub.store
            .set_setting("permissions", &json!({"read_workspace_file": "deny"}))
            .unwrap();
        discovery
            .discover_for_calls(&root, &hub, &tools, "test", &abort, &calls)
            .await;
        assert!(discovery.guidance().is_none());
        hub.store
            .set_setting("permissions", &json!({"read_workspace_file": "ask"}))
            .unwrap();
        discovery
            .discover_for_calls(&root, &hub, &tools, "test", &abort, &calls)
            .await;
        assert!(discovery.guidance().is_none());
        hub.store.set_setting("permissions", &json!({})).unwrap();
        discovery
            .discover_for_calls(&root, &hub, &tools, "test", &abort, &calls)
            .await;
        let guidance = discovery.guidance().unwrap();
        assert!(guidance.contains("PERMISSION_SCOPED_RULE"));
        assert!(guidance.contains("\"source\":\"static/AGENTS.md\""));
    }

    #[tokio::test]
    async fn project_instructions_discovery_skips_symlink_binary_invalid_empty_and_escape() {
        let dir = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let outside_file = outside.path().join("secret.md");
        fs::write(&outside_file, "OUTSIDE_SECRET").unwrap();
        for bad in ["link", "binary", "invalid", "empty", "directory"] {
            fs::create_dir_all(root.join(bad)).unwrap();
            fs::write(root.join(bad).join("file.txt"), "x").unwrap();
        }
        #[cfg(unix)]
        std::os::unix::fs::symlink(&outside_file, root.join("link/AGENTS.md")).unwrap();
        #[cfg(not(unix))]
        fs::write(root.join("link/AGENTS.md"), "OUTSIDE_SECRET").unwrap();
        fs::write(root.join("binary/AGENTS.md"), b"BINARY_MARK\0\r\n").unwrap();
        fs::write(root.join("invalid/AGENTS.md"), b"INVALID_MARK\xff").unwrap();
        fs::write(root.join("empty/AGENTS.md"), " \n\r\n").unwrap();
        fs::create_dir(root.join("directory/AGENTS.md")).unwrap();
        fs::create_dir_all(root.join("claude")).unwrap();
        fs::write(root.join("claude/CLAUDE.md"), "CLAUDE_FALLBACK_RULE").unwrap();
        fs::write(root.join("claude/file.txt"), "x").unwrap();
        fs::write(outside.path().join("file.txt"), "x").unwrap();
        let outside_raw = outside
            .path()
            .join("file.txt")
            .to_string_lossy()
            .into_owned();
        let calls: Vec<(String, Value)> = ["link", "binary", "invalid", "empty", "directory"]
            .into_iter()
            .map(|dir| {
                (
                    "read_workspace_file".to_string(),
                    json!({"file_path": format!("{dir}/file.txt")}),
                )
            })
            .chain([
                (
                    "read_workspace_file".to_string(),
                    json!({"file_path": "claude/file.txt"}),
                ),
                (
                    "read_workspace_file".to_string(),
                    json!({"file_path": outside_raw}),
                ),
                (
                    "grep_workspace".to_string(),
                    json!({"dir_path": "../file.txt", "pattern": "x"}),
                ),
            ])
            .collect();
        let (hub, _services, tools, abort) = setup(&root).await;
        let mut discovery = InstructionDiscovery::default();
        discovery.reset_if_root_changed(Some(&root));
        discovery
            .discover_for_calls(&root, &hub, &tools, "test", &abort, &calls)
            .await;
        let guidance = discovery.guidance().unwrap();
        assert!(guidance.contains("CLAUDE_FALLBACK_RULE"));
        assert!(guidance.contains("\"source\":\"claude/CLAUDE.md\""));
        for forbidden in ["OUTSIDE_SECRET", "BINARY_MARK", "INVALID_MARK"] {
            assert!(!guidance.contains(forbidden), "{forbidden}");
        }
        assert_eq!(discovery.seen.len(), 1);
    }

    #[tokio::test]
    async fn project_instructions_discovery_enforces_total_budget() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        fs::write(
            root.join("AGENTS.md"),
            format!("ROOT_MARK{}", "r".repeat(20 * 1024)),
        )
        .unwrap();
        let chain = ["a", "b", "c", "d", "e"];
        let mut path = root.clone();
        for (index, name) in chain.iter().enumerate() {
            path.push(name);
            fs::create_dir_all(&path).unwrap();
            let marker = format!("{}_MARK", name.to_uppercase());
            let body = match index {
                0..=2 => format!("{marker}{}", "x".repeat(LIMIT - marker.len())),
                3 => format!("{marker}{}D_TAIL", "y".repeat(LIMIT - marker.len() - 6 - 4)),
                _ => format!("{marker}{}", "z".repeat(5 * 1024)),
            };
            fs::write(path.join("AGENTS.md"), body).unwrap();
        }
        fs::write(path.join("file.tsx"), "x").unwrap();
        let (hub, services, tools, abort) = setup(&root).await;
        let mut discovery = InstructionDiscovery::default();
        discovery.reset_if_root_changed(Some(&root));
        discovery
            .load_root(&hub, &services, &tools, "test", &abort)
            .await;
        discovery
            .discover_for_calls(
                &root,
                &hub,
                &tools,
                "test",
                &abort,
                &[(
                    "read_workspace_file".to_string(),
                    json!({"file_path": "a/b/c/d/e/file.tsx"}),
                )],
            )
            .await;
        let guidance = discovery.guidance().unwrap();
        for expected in ["ROOT_MARK", "A_MARK", "B_MARK", "C_MARK", "D_MARK"] {
            assert!(guidance.contains(expected), "{expected}");
        }
        assert!(!guidance.contains("D_TAIL"));
        assert!(!guidance.contains("E_MARK"));
        assert!(guidance.contains("256 KiB total"));
        assert_eq!(discovery.used_bytes, TOTAL_LIMIT);
        assert!(discovery.budget_reached);
    }
}
