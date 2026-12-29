//! Native coding verification tool.
//!
//! The tool detects the target project's verification profile, executes the
//! planned commands through the existing managed-command policy, and returns
//! structured evidence. It does not implement a second command runtime.

mod gradle;

use crate::compat_tools::{
    resolve_coding_workspace, run_managed_command, CodingWorkspace, CommandPolicy,
};
use crate::{Tool, ToolServices};
use anyhow::Result;
use async_trait::async_trait;
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashSet};
use std::path::{Component, Path, PathBuf};
use worldbase_coding::verification_runner::{run_profile_with_timeout, VerificationExecutor};
use worldbase_coding::{
    detect_profile, select_minimal_profile, CodingPolicy, CommandOutcome, VerificationCommand,
    VerificationProfile,
};

/// The tool schema and the automatic selection in the agent share this bound.
pub const MAX_CHANGED_FILES: usize = 200;

pub struct CodingVerifyTool;

#[async_trait]
impl Tool for CodingVerifyTool {
    fn name(&self) -> &str {
        "coding_verify"
    }

    fn description(&self) -> &str {
        "Run the detected verification profile (typecheck, lint, tests, and build) for the active managed project or selected folder workspace. Use this after code edits before reporting a coding task as completed."
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "project_id": {
                    "type": "string",
                    "description": "Optional managed project ID. Omit to use the conversation's active project or selected folder workspace."
                },
                "changed_files": {
                    "type": "array",
                    "items": { "type": "string" },
                    "maxItems": MAX_CHANGED_FILES,
                    "description": "Files changed in this run. Use relative paths for the primary folder and absolute paths for additional selected folders. Each changed folder uses its own verification profile."
                },
                "files": {
                    "type": "array",
                    "items": { "type": "string" },
                    "maxItems": MAX_CHANGED_FILES,
                    "description": "Compatibility alias for changed_files."
                }
            },
            // project_id is optional: folder workspaces are first-class coding roots.
        })
    }

    fn domain(&self) -> &str {
        "desktop"
    }

    fn permission(&self) -> &str {
        "ask"
    }

    fn electron_native(&self) -> bool {
        true
    }

    async fn execute(&self, input: Value, services: &ToolServices) -> Result<Value> {
        let workspace = resolve_coding_workspace(&input, services)?;
        let Some(folders) = services
            .folder_workspace
            .as_ref()
            .filter(|folders| !workspace.is_project() && !folders.additional.is_empty())
        else {
            let files = changed_files_from_input(&input, &workspace.root)?;
            return verify_workspace(services, &workspace, &files).await;
        };

        // A single run can modify several projects. Validate all paths first,
        // then run only the profiles of the affected folders, each in its own cwd.
        let mut groups = BTreeMap::<PathBuf, Vec<PathBuf>>::new();
        for file in parse_changed_files(&input)? {
            let (root, path) = folders.resolve(&file)?;
            let path = path.canonicalize().unwrap_or(path);
            groups
                .entry(root.to_owned())
                .or_default()
                .push(path.strip_prefix(root)?.to_owned());
        }
        if groups.is_empty() {
            // An explicit empty array verifies the primary root only.
            // Retain its identity just like a nonempty one-folder selection.
            let mut report = verify_workspace(services, &workspace, &[]).await?;
            report["workspaceRoot"] = json!(workspace.root);
            return Ok(report);
        }
        let mut reports = Vec::new();
        for (root, files) in groups {
            let project = CodingWorkspace {
                project_id: None,
                root,
            };
            let mut report = verify_workspace(services, &project, &files).await?;
            report["workspaceRoot"] = json!(project.root);
            reports.push(report);
        }
        if reports.len() == 1 {
            return Ok(reports.remove(0));
        }
        // Keep command evidence at the top level for the coding gate.
        let mut outcomes = Vec::new();
        let mut diagnostics = Vec::new();
        for report in &mut reports {
            for (field, combined) in [
                ("outcomes", &mut outcomes),
                ("diagnostics", &mut diagnostics),
            ] {
                if let Some(entries) = report[field].as_array_mut() {
                    for mut entry in std::mem::take(entries) {
                        entry["workspaceRoot"] = report["workspaceRoot"].clone();
                        combined.push(entry);
                    }
                }
            }
        }
        Ok(json!({
            "passed": reports.iter().all(|report| report["passed"] == true),
            "workspaceKind": "folder",
            "workspaces": reports,
            "outcomes": outcomes,
            "diagnostics": diagnostics
        }))
    }
}

async fn verify_workspace(
    services: &ToolServices,
    workspace: &CodingWorkspace,
    changed_files: &[PathBuf],
) -> Result<Value> {
    let root = &workspace.root;
    let profile = detect_profile(root)?;
    let selected = select_minimal_profile(&profile, changed_files);
    let selection = selection_payload(&selected, changed_files.len());

    // Docs-only changes select no commands: nothing can fail, so report a
    // clean result instead of inventing a command or running the full set.
    // This also applies when the project has no detectable verification
    // profile at all; code changes still retain the existing unsupported
    // result below.
    if selected.commands.is_empty()
        && (!profile.commands.is_empty() || changed_files_are_docs_only(changed_files))
    {
        return Ok(json!({
            "passed": true,
            "projectId": workspace.project_id.as_deref(),
            "workspaceKind": workspace_kind(workspace),
            "selection": selection,
            "profile": profile_payload(&selected),
            "outcomes": [],
            "diagnostics": []
        }));
    }

    if let Some(reason) = worldbase_coding::verification::unavailable_reason(&profile) {
        return Ok(json!({
            "passed": false,
            "projectId": workspace.project_id.as_deref(),
            "workspaceKind": workspace_kind(workspace),
            "reason": reason,
            "message": profile.source,
            "selection": selection,
            "profile": profile_payload(&profile),
            "outcomes": [],
            "diagnostics": []
        }));
    }

    if profile.commands.is_empty() {
        return Ok(json!({
            "passed": false,
            "projectId": workspace.project_id.as_deref(),
            "workspaceKind": workspace_kind(workspace),
            "reason": "no_supported_verification_profile",
            "message": profile.source,
            "selection": selection,
            "profile": profile_payload(&profile),
            "outcomes": [],
            "diagnostics": []
        }));
    }

    // A test script is untrusted even when the user authorized verification.
    // The lease covers the whole profile so later steps see prior artifacts.
    let snapshot = worldbase_exec::sandbox::verification_copy(root, services.abort.clone()).await?;
    let execution_root = snapshot.path().canonicalize()?;
    let policy = CodingPolicy::default();
    let executor = ProjectCommandExecutor {
        services,
        workspace,
        root: &execution_root,
        junit: std::sync::OnceLock::new(),
    };
    let evidence = run_profile_with_timeout(
        &selected,
        &executor,
        policy.max_verification_commands,
        policy.command_timeout_ms,
    )
    .await;

    let mut report = json!({
        "passed": evidence.passed,
        "isolatedCopy": true,
        "projectId": workspace.project_id.as_deref(),
        "workspaceKind": workspace_kind(workspace),
        "selection": selection,
        "profile": profile_payload(&evidence.profile),
        "outcomes": evidence.outcomes.iter().map(outcome_payload).collect::<Vec<_>>(),
        "diagnostics": evidence.diagnostics
    });
    if let Some(counts) = executor.junit.into_inner() {
        if let Some(index) = evidence
            .outcomes
            .iter()
            .position(worldbase_coding::verification::fresh_gradle_root_test)
        {
            counts.attach(&mut report, index);
        }
    }
    Ok(report)
}

fn changed_files_from_input(input: &Value, root: &Path) -> Result<Vec<PathBuf>> {
    let files = parse_changed_files(input)?;
    for (index, path) in files.iter().enumerate() {
        anyhow::ensure!(
            !path.is_absolute() || path.starts_with(root),
            "changed_files[{index}] is outside the project root: {}",
            path.display()
        );
    }
    Ok(files)
}

fn parse_changed_files(input: &Value) -> Result<Vec<PathBuf>> {
    let Some(raw) = input.get("changed_files").or_else(|| input.get("files")) else {
        return Ok(Vec::new());
    };
    let Some(entries) = raw.as_array() else {
        anyhow::bail!("changed_files must be an array of strings");
    };
    anyhow::ensure!(
        entries.len() <= MAX_CHANGED_FILES,
        "changed_files supports at most {MAX_CHANGED_FILES} entries, got {}",
        entries.len()
    );

    let mut seen = HashSet::new();
    let mut files = Vec::with_capacity(entries.len());
    for (index, entry) in entries.iter().enumerate() {
        let Some(value) = entry.as_str() else {
            anyhow::bail!("changed_files[{index}] must be a string");
        };
        anyhow::ensure!(
            !value.trim().is_empty(),
            "changed_files[{index}] must be a non-empty string"
        );
        let path = PathBuf::from(value);
        anyhow::ensure!(
            !path
                .components()
                .any(|component| matches!(component, Component::ParentDir)),
            "changed_files[{index}] contains parent traversal: {value}"
        );
        if seen.insert(path.clone()) {
            files.push(path);
        }
    }
    Ok(files)
}

fn changed_files_are_docs_only(files: &[PathBuf]) -> bool {
    !files.is_empty()
        && files
            .iter()
            .all(|p| worldbase_coding::verification::documentation_only(p))
}

fn selection_payload(profile: &VerificationProfile, changed_file_count: usize) -> Value {
    json!({
        "changedFiles": changed_file_count,
        "commands": profile.commands.iter().map(|command| command.kind.label()).collect::<Vec<_>>(),
        "source": profile.source
    })
}

struct ProjectCommandExecutor<'a> {
    services: &'a ToolServices,
    workspace: &'a CodingWorkspace,
    root: &'a Path,
    junit: std::sync::OnceLock<gradle::Counts>,
}

#[async_trait]
impl VerificationExecutor for ProjectCommandExecutor<'_> {
    async fn execute(
        &self,
        command: &VerificationCommand,
        timeout_ms: u64,
    ) -> Result<CommandOutcome> {
        if self
            .services
            .abort
            .as_ref()
            .is_some_and(|abort| abort.is_cancelled())
        {
            return Ok(CommandOutcome {
                command: command.clone(),
                exit_code: None,
                stdout: String::new(),
                stderr: "verification cancelled before command start".into(),
                timed_out: false,
                cancelled: true,
                duration_ms: 0,
            });
        }

        let program = if command.args.is_empty() {
            command.program.clone()
        } else {
            format!("{} {}", command.program, command.args.join(" "))
        };
        let spill_dir: PathBuf = self.services.store.data_dir().join("tool-results");
        let started = std::time::Instant::now();
        let project_id = self.workspace.project_id.as_deref();
        let policy = CommandPolicy::Verification;
        let report_start = std::time::SystemTime::now();
        let value = run_managed_command(
            &program,
            self.root,
            (timeout_ms / 1_000).max(1),
            project_id,
            worldbase_exec::sandbox::Profile::Workspace,
            Some(self.root),
            Some(self.services.projects.clone()),
            policy,
            Some(&spill_dir),
            self.services.abort.clone(),
        )
        .await?;

        // The diagnostic parser must see the user's tree, not a directory
        // that disappears before the next edit. This translates text only.
        let stream = |key: &str| {
            crate::compat_tools::verification_output(
                value[key].as_str().unwrap_or_default(),
                self.root,
                &self.workspace.root,
            )
        };
        let outcome = CommandOutcome {
            command: command.clone(),
            exit_code: value
                .get("exitCode")
                .or_else(|| value.get("exit_code"))
                .and_then(Value::as_i64)
                .and_then(|code| i32::try_from(code).ok()),
            stdout: stream("stdout"),
            stderr: worldbase_coding::verification::project_stderr(
                command,
                &self.workspace.root,
                &stream("stderr"),
            ),
            timed_out: value
                .get("timedOut")
                .or_else(|| value.get("timed_out"))
                .and_then(Value::as_bool)
                .unwrap_or(false)
                || value.get("status").and_then(Value::as_str) == Some("running"),
            cancelled: self
                .services
                .abort
                .as_ref()
                .is_some_and(|abort| abort.is_cancelled()),
            duration_ms: started.elapsed().as_millis().min(u64::MAX as u128) as u64,
        };
        // Read before another command (e.g. build) can replace the reports.
        // The Java verification profile runs at most one root test task.
        if worldbase_coding::verification::fresh_gradle_root_test(&outcome) {
            let root = self.root.to_path_buf();
            if let Ok(Some(counts)) =
                tokio::task::spawn_blocking(move || gradle::read(&root, report_start)).await
            {
                let _ = self.junit.set(counts);
            }
        }
        Ok(outcome)
    }
}

fn workspace_kind(workspace: &CodingWorkspace) -> &'static str {
    if workspace.is_project() {
        "managed_project"
    } else {
        "folder"
    }
}

fn profile_payload(profile: &VerificationProfile) -> Value {
    json!({
        "projectKind": profile.project_kind,
        "packageManager": profile.package_manager,
        "source": profile.source,
        "commands": profile.commands.iter().map(|command| json!({
            "kind": command.kind,
            "program": command.program,
            "args": command.args,
            "required": command.required,
            "description": command.description
        })).collect::<Vec<_>>()
    })
}

fn outcome_payload(outcome: &CommandOutcome) -> Value {
    let mut report = json!({
        "kind": outcome.command.kind,
        "passed": outcome.succeeded(),
        "required": outcome.command.required,
        "program": outcome.command.program,
        "args": outcome.command.args,
        "exitCode": outcome.exit_code,
        "timedOut": outcome.timed_out,
        "cancelled": outcome.cancelled,
        "durationMs": outcome.duration_ms,
        "stdout": worldbase_coding::verification::verification_stdout(outcome),
        "stderr": worldbase_coding::verification::verification_stderr(outcome)
    });
    crate::compat_tools::dependencies::annotate(&mut report);
    report
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use worldbase_coding::{PackageManager, ProjectKind, VerificationCheckKind};

    fn profile(root: &Path) -> VerificationProfile {
        let command = |kind: VerificationCheckKind| VerificationCommand {
            kind,
            program: "pnpm".into(),
            args: vec!["run".into(), kind.label().into()],
            required: true,
            description: kind.label().into(),
        };
        VerificationProfile {
            project_kind: ProjectKind::FrontendNode,
            package_manager: Some(PackageManager::Pnpm),
            root: root.to_path_buf(),
            commands: vec![
                command(VerificationCheckKind::Typecheck),
                command(VerificationCheckKind::Lint),
                command(VerificationCheckKind::Test),
                command(VerificationCheckKind::Build),
            ],
            source: "package.json".into(),
        }
    }

    fn services(root: &Path) -> (ToolServices, PathBuf) {
        let workspace = root.join("workspace");
        let projects = root.join("projects");
        let project = projects.join("alpha");
        std::fs::create_dir_all(&workspace).unwrap();
        std::fs::create_dir_all(&project).unwrap();
        let store = Arc::new(worldbase_memory::Store::open(&root.join("store.sqlite")).unwrap());
        let services = ToolServices {
            host: Arc::new(crate::HostBridge::new()),
            current_stream: Arc::new(std::sync::Mutex::new(String::new())),
            abort: None,
            workspace,
            folder_workspace: None,
            target_project_id: None,
            created_project_id: Arc::new(std::sync::Mutex::new(None)),
            allowed_mcp_server_ids: None,
            todo_items: Arc::new(std::sync::Mutex::new(Vec::new())),
            read_files: Arc::new(std::sync::Mutex::new(std::collections::HashSet::new())),
            visible_tool_catalog: None,
            catalog_runtime: None,
            conversation_id: None,
            cross_conversation_recall: false,
            allowed_project_ids: None,
            store: store.clone(),
            memory_queue: None,
            memory_scopes: Vec::new(),
            skills: Arc::new(worldbase_skills::SkillRegistry::new(vec![])),
            scheduler: Arc::new(worldbase_scheduler::Scheduler::new(store)),
            mcp: Arc::new(worldbase_mcp_client::McpManager::default()),
            projects: Arc::new(worldbase_project_runtime::ProjectRuntime::new(projects)),
            group_collaboration: None,
            subagent_runtime: None,
            plugins: None,
        };
        (services, project)
    }

    fn kinds(profile: &VerificationProfile) -> Vec<&'static str> {
        profile
            .commands
            .iter()
            .map(|command| command.kind.label())
            .collect()
    }

    #[test]
    fn profile_payload_does_not_expose_absolute_root() {
        let profile = VerificationProfile {
            project_kind: ProjectKind::FrontendNode,
            package_manager: Some(PackageManager::Pnpm),
            root: PathBuf::from("/private/secret/project"),
            commands: vec![VerificationCommand {
                kind: VerificationCheckKind::Build,
                program: "pnpm".into(),
                args: vec!["run".into(), "build".into()],
                required: true,
                description: "build".into(),
            }],
            source: "package.json".into(),
        };
        let payload = profile_payload(&profile).to_string();
        assert!(!payload.contains("/private/secret/project"));
        assert!(payload.contains("pnpm"));
    }

    #[test]
    fn coding_verify_descriptor_is_native_and_permissioned() {
        let tool = CodingVerifyTool;
        assert_eq!(tool.name(), "coding_verify");
        assert!(tool.electron_native());
        assert_eq!(tool.domain(), "desktop");
        assert_eq!(tool.permission(), "ask");
    }

    #[test]
    fn schema_advertises_changed_files_and_files_alias() {
        let schema = CodingVerifyTool.input_schema();
        assert_eq!(schema["properties"]["changed_files"]["type"], "array");
        assert_eq!(schema["properties"]["changed_files"]["maxItems"], 200);
        assert_eq!(schema["properties"]["files"]["type"], "array");
    }

    #[test]
    fn code_changes_select_typecheck_lint_and_test_without_build() {
        let root = Path::new("/workspace/project");
        let files =
            changed_files_from_input(&json!({ "changed_files": ["src/lib/math.ts"] }), root)
                .unwrap();
        let selected = select_minimal_profile(&profile(root), &files);
        assert_eq!(kinds(&selected), vec!["typecheck", "lint", "test"]);
        let selection = selection_payload(&selected, files.len());
        assert_eq!(selection["changedFiles"], 1);
        assert_eq!(selection["commands"], json!(["typecheck", "lint", "test"]));
    }

    #[test]
    fn manifest_changes_keep_the_full_profile() {
        let root = Path::new("/workspace/project");
        let files =
            changed_files_from_input(&json!({ "changed_files": ["package.json"] }), root).unwrap();
        let selected = select_minimal_profile(&profile(root), &files);
        assert_eq!(kinds(&selected), vec!["typecheck", "lint", "test", "build"]);
    }

    #[test]
    fn files_alias_deduplicates_while_preserving_first_seen_order() {
        let root = Path::new("/workspace/project");
        let files = changed_files_from_input(
            &json!({ "files": ["src/b.ts", "src/a.ts", "src/b.ts"] }),
            root,
        )
        .unwrap();
        assert_eq!(
            files,
            vec![PathBuf::from("src/b.ts"), PathBuf::from("src/a.ts")]
        );
    }

    #[test]
    fn absolute_paths_outside_the_project_are_rejected() {
        let error = changed_files_from_input(
            &json!({ "changed_files": ["/tmp/outside/file.ts"] }),
            Path::new("/workspace/project"),
        )
        .unwrap_err();
        assert!(error.to_string().contains("outside the project root"));
    }

    #[test]
    fn more_than_two_hundred_changed_files_are_rejected() {
        let files = (0..=MAX_CHANGED_FILES)
            .map(|index| format!("src/file-{index}.ts"))
            .collect::<Vec<_>>();
        let error = changed_files_from_input(
            &json!({ "changed_files": files }),
            Path::new("/workspace/project"),
        )
        .unwrap_err();
        assert!(error.to_string().contains("at most 200"));
    }

    #[test]
    fn selection_payload_does_not_expose_the_project_root() {
        let root = Path::new("/private/secret/project");
        let files = vec![PathBuf::from("src/lib/math.ts")];
        let selected = select_minimal_profile(&profile(root), &files);
        let payload = selection_payload(&selected, files.len()).to_string();
        assert!(!payload.contains("/private/secret/project"));
        assert!(payload.contains("typecheck"));
        assert!(payload.contains("minimal"));
    }

    #[test]
    fn verification_policy_accepts_rust_and_python_profile_commands() {
        use crate::compat_tools::validate_verification_command;
        for command in [
            "cargo fmt --all -- --check --quiet",
            "cargo test",
            ".venv/bin/pytest -vv",
            ".venv/bin/flake8 datadog_lambda/",
            ".venv/bin/python -m compileall -q .",
            "python3 -m compileall -q .",
            "python3 -B -m unittest test_inventory",
            "python3 -B -m unittest discover -s tests",
        ] {
            assert!(
                validate_verification_command(command).is_ok(),
                "expected allow: {command}"
            );
        }
        for command in [
            "rm -rf /",
            "sudo cargo test",
            "cargo test && true",
            "../pytest",
        ] {
            assert!(
                validate_verification_command(command).is_err(),
                "expected deny: {command}"
            );
        }
    }

    #[test]
    fn python_profile_prefers_venv_executables_and_detects_flake8() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        std::fs::write(
            root.join("pyproject.toml"),
            r#"
[tool.poetry]
name = "datadog-like"
packages = [{ include = "datadog_lambda" }]

[tool.poetry.group.dev.dependencies]
flake8 = "^6.0"
pytest = "^8.0"
"#,
        )
        .unwrap();
        std::fs::write(root.join("poetry.lock"), "package = []\n").unwrap();
        for executable in ["pytest", "python", "flake8"] {
            let path = root.join(".venv/bin").join(executable);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, "#!/bin/sh\n").unwrap();
        }

        let profile = detect_profile(root).unwrap();
        let commands = profile
            .commands
            .iter()
            .map(|command| {
                (
                    command.program.as_str(),
                    command.args.clone(),
                    command.kind.label(),
                    command.required,
                )
            })
            .collect::<Vec<_>>();
        assert!(commands.iter().any(|(program, args, kind, _)| {
            *program == ".venv/bin/pytest" && *kind == "test" && args == &vec!["-vv".to_string()]
        }));
        assert!(commands.iter().any(|(program, args, kind, _)| {
            *program == ".venv/bin/python"
                && *kind == "build"
                && args
                    == &vec![
                        "-m".to_string(),
                        "compileall".to_string(),
                        "-q".to_string(),
                        ".".to_string(),
                    ]
        }));
        assert!(commands.iter().any(|(program, args, kind, _)| {
            *program == ".venv/bin/flake8"
                && *kind == "lint"
                && args == &vec!["datadog_lambda/".to_string()]
        }));
        assert!(profile.source.contains(".venv/bin"));
        assert!(profile.source.contains("flake8"));
    }

    #[test]
    fn python_flake8_configuration_is_required_and_non_venv_fallback_kept() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        std::fs::write(root.join("requirements.txt"), "pytest\nflake8\n").unwrap();
        std::fs::write(root.join(".flake8"), "[flake8]\nmax-line-length = 100\n").unwrap();
        let profile = detect_profile(root).unwrap();
        let flake8 = profile
            .commands
            .iter()
            .find(|command| command.program == "flake8")
            .expect("flake8 command");
        assert!(flake8.required);
        let pytest = profile
            .commands
            .iter()
            .find(|command| command.kind == VerificationCheckKind::Test)
            .unwrap();
        assert_eq!(pytest.program, "pytest");
        assert!(pytest.args.is_empty());
        let build = profile
            .commands
            .iter()
            .find(|command| command.kind == VerificationCheckKind::Build)
            .unwrap();
        assert_eq!(build.program, "python");
    }

    #[test]
    fn node_profile_skips_long_running_watch_scripts() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        std::fs::write(
            root.join("package.json"),
            json!({
                "name": "watch-fixture",
                "scripts": {
                    "typecheck": "tsc --noEmit",
                    "lint": "eslint .",
                    "test": "jest --watch",
                    "build": "vite build"
                }
            })
            .to_string(),
        )
        .unwrap();
        let profile = detect_profile(root).unwrap();
        assert_eq!(kinds(&profile), vec!["typecheck", "lint", "build"]);
        assert!(profile.source.contains("skipped long-running"));
        assert!(profile.source.contains("test"));

        std::fs::write(
            root.join("package.json"),
            json!({
                "name": "watch-only",
                "scripts": { "test": "vitest --watch" }
            })
            .to_string(),
        )
        .unwrap();
        let profile = detect_profile(root).unwrap();
        assert!(profile.commands.is_empty());
        assert_eq!(
            worldbase_coding::verification::unavailable_reason(&profile),
            Some("long_running_script_skipped")
        );
        assert!(profile.source.contains("skipped long-running"));
    }

    #[tokio::test]
    async fn missing_node_modules_reports_unavailable_without_running_commands() {
        let temp = tempfile::tempdir().unwrap();
        let (tool_services, project) = services(temp.path());
        std::fs::write(
            project.join("package.json"),
            json!({
                "name": "missing-deps",
                "dependencies": { "left-pad": "^1.3.0" },
                "scripts": {
                    "typecheck": "tsc --noEmit",
                    "lint": "eslint .",
                    "test": "vitest run",
                    "build": "vite build"
                }
            })
            .to_string(),
        )
        .unwrap();
        let result = CodingVerifyTool
            .execute(
                json!({
                    "project_id": "alpha",
                    "changed_files": ["src/index.ts"]
                }),
                &tool_services,
            )
            .await
            .unwrap();
        assert_eq!(result["passed"], false);
        assert_eq!(result["reason"], "dependencies_missing");
        assert_eq!(result["outcomes"], json!([]));
        assert!(result["message"]
            .as_str()
            .unwrap()
            .contains("node_modules is missing"));
        assert!(!project.join("node_modules").exists());
    }

    #[tokio::test]
    async fn docs_only_changes_pass_without_running_commands() {
        let temp = tempfile::tempdir().unwrap();
        let (tool_services, project) = services(temp.path());
        std::fs::write(
            project.join("package.json"),
            json!({
                "name": "verify-selection-test",
                "scripts": {
                    "typecheck": "echo typecheck",
                    "lint": "echo lint",
                    "test": "echo test",
                    "build": "echo build"
                }
            })
            .to_string(),
        )
        .unwrap();

        let result = CodingVerifyTool
            .execute(
                json!({
                    "project_id": "alpha",
                    "changed_files": ["docs/guide.md"]
                }),
                &tool_services,
            )
            .await
            .unwrap();

        assert_eq!(result["passed"], true);
        assert_eq!(result["selection"]["commands"], json!([]));
        assert_eq!(result["outcomes"], json!([]));
        assert_eq!(result["diagnostics"], json!([]));

        // A docs-only change needs no verification even when no package.json
        // profile can be detected.
        let bare = tempfile::tempdir().unwrap();
        let (bare_services, _) = services(bare.path());
        let bare_result = CodingVerifyTool
            .execute(
                json!({
                    "project_id": "alpha",
                    "files": ["README.md"]
                }),
                &bare_services,
            )
            .await
            .unwrap();
        assert_eq!(bare_result["passed"], true);
        assert_eq!(bare_result["selection"]["commands"], json!([]));
        assert_eq!(bare_result["outcomes"], json!([]));
    }
}
