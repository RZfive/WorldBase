//! Project verification profile detection and command execution planning.

#[path = "verification/compiled_tests.rs"]
mod compiled_tests;
#[path = "verification/go.rs"]
mod go;
#[path = "verification/gradle.rs"]
pub(crate) mod gradle;
pub use gradle::fresh_gradle_root_test;
#[path = "verification/java.rs"]
mod java;
#[path = "verification/node_test.rs"]
pub(crate) mod node_test;
#[path = "verification/pytest.rs"]
pub(crate) mod pytest;
pub use pytest::is_pytest_invocation;
#[path = "verification/python.rs"]
mod python;
#[path = "verification/rust.rs"]
mod rust;
#[path = "verification/unittest.rs"]
pub(crate) mod unittest;
pub use unittest::project_stderr;

use crate::model::{
    CommandOutcome, PackageManager, ProjectKind, VerificationCheckKind, VerificationCommand,
    VerificationProfile,
};
use anyhow::{Context, Result};
use serde_json::Value;
use std::{
    borrow::Cow,
    collections::BTreeSet,
    io::Read,
    path::{Component, Path, PathBuf},
};

/// An outcome is checked again when a receipt reaches the completion
/// gate. Preserve a real nonempty result even if the first and last
/// packages had nothing to run. Never infer a pass from a shortened log.
fn active_line<'a>(text: &'a str, runner: &str) -> Option<&'a str> {
    let parse = match runner {
        "go test" => compiled_tests::go_result,
        "cargo test" => compiled_tests::rust_result,
        "gradle test" => gradle::task_result,
        _ => return None,
    };
    text.lines()
        .find(|line| line.len() <= 1024 && parse(line) == Some(true))
}

fn edges(text: &str, mut end: usize, keep_tail: usize) -> (&str, &str) {
    let mut start = text.len() - keep_tail;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    while !text.is_char_boundary(start) {
        start += 1;
    }
    (&text[..end], &text[start..])
}

/// Preserve the end of the run as well as its beginning. The full private
/// buffer is only used for diagnostics, never sent as tool content.
fn test_excerpt<'a>(stdout: &'a str, runner: &str) -> Cow<'a, str> {
    let text = crate::error_analyzer::strip_ansi(stdout);
    if text.len() <= 4096 {
        return text;
    }
    let (head, tail) = edges(&text, 1800, 2000);
    if let Some(line) = active_line(&text, runner) {
        if !head.lines().chain(tail.lines()).any(|part| part == line) {
            // Leave room for one complete line and both omission markers.
            let (head, tail) = edges(&text, 1350, 1450);
            return format!(
                "{head}\n[{runner} output shortened. Retained test result.]\n{line}\n[…]\n{tail}"
            )
            .into();
        }
    }
    format!(
        "{head}\n[{runner} output shortened. See verification diagnostics and final summary.]\n{tail}"
    )
    .into()
}

pub(crate) fn planned_cargo_test(cmd: &VerificationCommand) -> bool {
    cmd.kind == VerificationCheckKind::Test && cmd.program == "cargo" && cmd.args == ["test"]
}

pub(crate) fn planned_go_test(cmd: &VerificationCommand) -> bool {
    cmd.kind == VerificationCheckKind::Test && cmd.program == "go" && cmd.args == ["test", "./..."]
}

/// The verdict and its diagnostic use the same evidence. A runner can
/// exit zero after filtering out every test or ignoring test failures.
pub(crate) fn test_rejection(outcome: &CommandOutcome) -> Option<(&'static str, &'static str)> {
    if outcome.command.kind != VerificationCheckKind::Test
        || outcome.exit_code != Some(0)
        || outcome.cancelled
        || outcome.timed_out
    {
        return None;
    }
    if unittest::missing_run(outcome) {
        Some((
            "unittest_no_coverage",
            "No regular passing unittest case confirmed. Check discovery, skipped cases, expected failures and the test summary before reporting success.",
        ))
    } else if node_test::missing_run(outcome) {
        Some((
            "node_test_no_coverage",
            "No confirmed node:test run. Check registration, skipped or TODO tests and the final TAP summary. A file-only pass is insufficient.",
        ))
    } else {
        pytest::rejection(outcome)
            .or_else(|| gradle::rejection(outcome))
            .or_else(|| compiled_tests::rejection(outcome))
    }
}

/// Keep large test logs private while preserving the summary in the receipt.
pub fn verification_stdout(outcome: &CommandOutcome) -> Cow<'_, str> {
    if planned_cargo_test(&outcome.command) {
        test_excerpt(&outcome.stdout, "cargo test")
    } else if planned_go_test(&outcome.command) {
        test_excerpt(&outcome.stdout, "go test")
    } else if gradle::planned(&outcome.command) {
        gradle::preview(&outcome.stdout)
    } else if pytest::planned(&outcome.command) {
        test_excerpt(&outcome.stdout, "pytest")
    } else if unittest::planned(&outcome.command) {
        test_excerpt(&outcome.stdout, "unittest")
    } else {
        node_test::verification_stdout(outcome)
    }
}

/// unittest writes test summaries to stderr, independently of stdout.
pub fn verification_stderr(outcome: &CommandOutcome) -> Cow<'_, str> {
    if unittest::planned(&outcome.command) {
        test_excerpt(&outcome.stderr, "unittest")
    } else if gradle::planned(&outcome.command) {
        test_excerpt(&outcome.stderr, "gradle test")
    } else {
        outcome.stderr.as_str().into()
    }
}

/// Explain why a detected profile cannot run verification safely, if the
/// profile deliberately skipped its commands instead of finding no project.
pub fn unavailable_reason(profile: &VerificationProfile) -> Option<&'static str> {
    if profile.project_kind == ProjectKind::FrontendNode
        && profile.source.contains("node_modules is missing")
    {
        Some("dependencies_missing")
    } else if profile.commands.is_empty() && profile.source.contains("skipped long-running") {
        Some("long_running_script_skipped")
    } else {
        None
    }
}

fn is_long_running_script_body(body: &str) -> bool {
    let lower = body.to_ascii_lowercase();
    let tokens = lower
        .split(|character: char| {
            character.is_whitespace()
                || matches!(character, ';' | '&' | '|' | '"' | '\'' | '(' | ')' | ',')
        })
        .map(str::trim)
        .filter(|token| !token.is_empty())
        .collect::<Vec<_>>();
    if tokens.iter().any(|token| {
        (token.starts_with("--watch") && !token.ends_with("=false"))
            || matches!(
                *token,
                "watch" | "watchall" | "serve" | "dev" | "start" | "preview" | "nodemon"
            )
            || token.contains("webpack-dev-server")
    }) {
        return true;
    }
    tokens.iter().any(|token| *token == "vite") && !tokens.iter().any(|token| *token == "build")
}

fn has_declared_dependencies(package: &Value) -> bool {
    [
        "dependencies",
        "devDependencies",
        "peerDependencies",
        "optionalDependencies",
    ]
    .iter()
    .any(|key| {
        package
            .get(*key)
            .and_then(Value::as_object)
            .is_some_and(|dependencies| !dependencies.is_empty())
    })
}

/// Source and manifest reads happen in the host before a sandboxed process
/// starts. Keep the validated handle through the bounded read.
pub fn read_workspace_text(root: &Path, path: &Path) -> Result<String> {
    use worldbase_exec::sandbox;
    const MAX_BYTES: u64 = 10 * 1024 * 1024;
    anyhow::ensure!(
        !sandbox::sensitive_path(path) && root.symlink_metadata()?.is_dir(),
        "protected path or invalid workspace"
    );
    let root = sandbox::validate_root(root)?;
    let target = path.canonicalize()?;
    anyhow::ensure!(target.starts_with(root), "file escapes workspace");
    let file = sandbox::open_authorized_file(&target)?;
    anyhow::ensure!(file.metadata()?.len() <= MAX_BYTES, "file exceeds 10 MiB");
    let mut text = String::new();
    file.take(MAX_BYTES + 1).read_to_string(&mut text)?;
    anyhow::ensure!(text.len() as u64 <= MAX_BYTES, "file exceeds 10 MiB");
    Ok(text)
}

/// Verification and dependency planning must agree on which manifest can
/// be read. Only an absent manifest allows fallback to another detector.
pub fn read_package_json(root: &Path) -> Result<Option<Value>> {
    let path = root.join("package.json");
    match path.symlink_metadata() {
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(err.into()),
        Ok(_) => {}
    }
    let text =
        read_workspace_text(root, &path).with_context(|| format!("read {}", path.display()))?;
    let value = serde_json::from_str(&text)
        .with_context(|| format!("invalid package.json at {}", path.display()))?;
    Ok(Some(value))
}

/// Plan verification commands for a project without executing anything.
///
/// Explicit project commands take priority over standalone test suites.
pub fn detect_profile(root: &Path) -> Result<VerificationProfile> {
    let Some(package) = read_package_json(root)? else {
        for detector in [rust::detect, go::detect, python::detect, java::detect] {
            if let Some(profile) = detector(root)? {
                return Ok(profile);
            }
        }
        if let Some(profile) = unittest::detect(root).or_else(|| node_test::detect(root)) {
            return Ok(profile);
        }
        return Ok(VerificationProfile {
            project_kind: ProjectKind::Unknown,
            package_manager: None,
            root: root.to_path_buf(),
            commands: Vec::new(),
            source:
                "No supported project manifest was found; no verification commands were planned."
                    .to_string(),
        });
    };
    let scripts = package.get("scripts").and_then(Value::as_object);
    if package.is_object()
        && (package.get("scripts").is_none() || scripts.is_some_and(|v| v.is_empty()))
        && package.get("workspaces").is_none()
        && !has_declared_dependencies(&package)
        && !root.join("package.json").is_symlink()
    {
        if let Some(profile) = node_test::detect(root) {
            return Ok(profile);
        }
    }
    let (package_manager, lockfile) = detect_package_manager(root);

    let missing_dependencies =
        has_declared_dependencies(&package) && !root.join("node_modules").is_dir();

    let script_candidates = [
        (
            VerificationCheckKind::Typecheck,
            &["typecheck", "type-check"][..],
        ),
        (VerificationCheckKind::Lint, &["lint"][..]),
        (VerificationCheckKind::Test, &["test"][..]),
        (VerificationCheckKind::Build, &["build"][..]),
    ];
    let mut commands = Vec::new();
    let mut detected_scripts = Vec::new();
    let mut skipped_scripts = Vec::new();

    for (kind, candidates) in script_candidates {
        let Some((script_name, script_body)) = scripts.and_then(|scripts| {
            candidates.iter().find_map(|candidate| {
                scripts
                    .get(*candidate)
                    .and_then(Value::as_str)
                    .map(|body| (*candidate, body))
            })
        }) else {
            continue;
        };

        if is_long_running_script_body(script_body) {
            skipped_scripts.push(format!("{script_name} (`{script_body}`)"));
            continue;
        }

        detected_scripts.push(script_name);
        commands.push(VerificationCommand {
            kind,
            program: package_manager_program(package_manager).into(),
            args: vec!["run".into(), script_name.into()],
            required: true,
            description: format!(
                "Run package.json script `{script_name}` with {} (declared as `{script_body}`).",
                package_manager_name(package_manager)
            ),
        });
    }

    let detected_scripts = if detected_scripts.is_empty() {
        "none".to_string()
    } else {
        detected_scripts.join(", ")
    };
    let manager_source = match lockfile {
        Some(lockfile) => format!(
            "package manager {} selected from {lockfile}",
            package_manager_name(package_manager)
        ),
        None => format!(
            "package manager {} defaulted because no supported lockfile was found",
            package_manager_name(package_manager)
        ),
    };
    let skipped_source = if skipped_scripts.is_empty() {
        String::new()
    } else {
        format!(
            " skipped long-running scripts (not run as verification): {}.",
            skipped_scripts.join(", ")
        )
    };
    let dependency_source = if missing_dependencies {
        " node_modules is missing while dependencies are declared; verification is unavailable instead of installing or running package manager commands."
    } else {
        ""
    };

    Ok(VerificationProfile {
        project_kind: ProjectKind::FrontendNode,
        package_manager: Some(package_manager),
        root: root.to_path_buf(),
        commands,
        source: format!(
            "Frontend Node project detected from package.json; {manager_source}; verification scripts: {detected_scripts}.{skipped_source}{dependency_source}"
        ),
    })
}

/// Select the smallest safe verification profile for a set of changed files.
///
/// This function is pure: it never reads the filesystem. Relative paths are
/// interpreted as project-relative, while absolute paths outside `profile.root`
/// are ignored. Code-only non-entry changes drop the build command; entry
/// points, config/style changes, and unrecognized non-doc files keep it
/// conservatively. Manifest or lockfile changes always retain the full profile.
pub fn select_minimal_profile(
    profile: &VerificationProfile,
    changed_files: &[PathBuf],
) -> VerificationProfile {
    if changed_files.is_empty() {
        return profile.clone();
    }

    let mut normalized = BTreeSet::new();
    for path in changed_files {
        if let Some(relative) = normalize_changed_path(&profile.root, path) {
            normalized.insert(relative);
        }
    }
    if normalized.is_empty() {
        return profile.clone();
    }

    let mut changes = ChangeFlags::default();
    for path in &normalized {
        changes.observe(path);
    }
    let file_count = normalized.len();

    let commands = if changes.docs_only() {
        Vec::new()
    } else if changes.manifest {
        profile.commands.clone()
    } else {
        let filtered = profile
            .commands
            .iter()
            .filter(|command| changes.keeps(command.kind))
            .cloned()
            .collect::<Vec<_>>();
        if filtered.is_empty() {
            fallback_commands(profile)
        } else {
            filtered
        }
    };

    let mut selected = profile.clone();
    selected.commands = commands;
    selected.source = minimal_source(&profile.source, file_count);
    selected
}

#[derive(Default)]
struct ChangeFlags {
    docs: bool,
    code: bool,
    compiled: bool,
    test_file: bool,
    style: bool,
    config: bool,
    test_config: bool,
    entry_point: bool,
    manifest: bool,
    other: bool,
}

impl ChangeFlags {
    fn observe(&mut self, path: &Path) {
        let Some(file_name) = path.file_name().and_then(|name| name.to_str()) else {
            self.other = true;
            return;
        };
        let file_name = file_name.to_ascii_lowercase();
        let extension = path
            .extension()
            .and_then(|extension| extension.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();

        if is_manifest(&file_name) {
            self.manifest = true;
            return;
        }
        if is_docs_or_image(&extension) {
            self.docs = true;
            return;
        }

        let test_file = is_test_file(path);
        let style = is_style(&extension);
        let config = is_config(&file_name);
        let test_config = is_test_config(&file_name);
        let code = is_code(&extension) && !config;
        let compiled = is_compiled_code(&extension);

        self.test_file |= test_file;
        self.style |= style;
        self.config |= config;
        self.test_config |= test_config;
        self.code |= code;
        self.compiled |= compiled;
        if code && !test_file && is_entry_point(path) {
            self.entry_point = true;
        }
        if !(test_file || style || config || code) {
            self.other = true;
        }
    }

    fn docs_only(&self) -> bool {
        self.docs
            && !self.manifest
            && !(self.code
                || self.test_file
                || self.style
                || self.config
                || self.test_config
                || self.other)
    }

    fn keeps(&self, kind: VerificationCheckKind) -> bool {
        match kind {
            VerificationCheckKind::Typecheck => {
                self.code || self.test_file || self.config || self.other
            }
            VerificationCheckKind::Lint => {
                self.code || self.test_file || self.style || self.config || self.other
            }
            VerificationCheckKind::Test => self.code || self.test_file || self.test_config,
            VerificationCheckKind::Build => {
                self.style
                    || self.config
                    || self.other
                    || self.compiled
                    || (self.code && self.entry_point)
            }
            VerificationCheckKind::Format | VerificationCheckKind::Custom => true,
        }
    }
}

fn fallback_commands(profile: &VerificationProfile) -> Vec<VerificationCommand> {
    profile
        .commands
        .iter()
        .filter(|command| command.required)
        .cloned()
        .collect()
}

fn minimal_source(source: &str, file_count: usize) -> String {
    let base = source
        .split_once(" (minimal: ")
        .map(|(base, _)| base)
        .unwrap_or(source);
    format!("{base} (minimal: {file_count} file(s))")
}

fn normalize_changed_path(root: &Path, path: &Path) -> Option<PathBuf> {
    let relative = if path.is_absolute() {
        path.strip_prefix(root).ok()?.to_path_buf()
    } else {
        path.to_path_buf()
    };
    normalize_relative_path(&relative)
}

fn normalize_relative_path(path: &Path) -> Option<PathBuf> {
    let mut normalized = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::Normal(part) => normalized.push(part),
            Component::ParentDir => {
                if !normalized.pop() {
                    return None;
                }
            }
            Component::RootDir | Component::Prefix(_) => return None,
        }
    }
    if normalized.as_os_str().is_empty() {
        None
    } else {
        Some(normalized)
    }
}

fn is_manifest(file_name: &str) -> bool {
    matches!(
        file_name,
        "package.json"
            | "cargo.toml"
            | "cargo.lock"
            | "go.mod"
            | "go.sum"
            | "go.work"
            | "pyproject.toml"
            | "setup.py"
            | "setup.cfg"
            | "requirements.txt"
            | "uv.lock"
            | "poetry.lock"
            | "pom.xml"
            | "build.gradle"
            | "build.gradle.kts"
            | "settings.gradle"
            | "settings.gradle.kts"
            | "gradle.properties"
            | "pnpm-lock.yaml"
            | "package-lock.json"
            | "yarn.lock"
            | "bun.lockb"
            | "bun.lock"
            | "npm-shrinkwrap.json"
    )
}

/// Mirrors the documentation branch of profile selection, including the
/// higher priority of dependency manifests such as requirements.txt.
pub fn documentation_only(path: &Path) -> bool {
    let mut changes = ChangeFlags::default();
    changes.observe(path);
    changes.docs_only()
}

fn is_docs_or_image(extension: &str) -> bool {
    matches!(
        extension,
        "md" | "mdx"
            | "txt"
            | "png"
            | "jpg"
            | "jpeg"
            | "gif"
            | "svg"
            | "webp"
            | "avif"
            | "ico"
            | "bmp"
            | "tiff"
    )
}

fn is_code(extension: &str) -> bool {
    matches!(
        extension,
        "ts" | "tsx"
            | "js"
            | "jsx"
            | "mjs"
            | "cjs"
            | "mts"
            | "cts"
            | "py"
            | "pyi"
            | "go"
            | "rs"
            | "java"
    )
}

fn is_compiled_code(extension: &str) -> bool {
    matches!(extension, "go" | "rs" | "java")
}

fn is_style(extension: &str) -> bool {
    matches!(extension, "css" | "scss" | "less" | "sass")
}

fn is_test_file(path: &Path) -> bool {
    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if file_name.contains(".test.") || file_name.contains(".spec.") {
        return true;
    }
    if (file_name.starts_with("test_") && file_name.ends_with(".py"))
        || file_name.ends_with("_test.py")
        || file_name.ends_with("_test.go")
    {
        return true;
    }
    path.components().any(|component| {
        component.as_os_str().to_str().is_some_and(|part| {
            part.eq_ignore_ascii_case("__tests__")
                || part.eq_ignore_ascii_case("tests")
                || part.eq_ignore_ascii_case("test")
        })
    })
}

fn is_config(file_name: &str) -> bool {
    let trimmed = file_name.trim_start_matches('.');
    (file_name.starts_with("tsconfig") && file_name.ends_with(".json"))
        || trimmed.starts_with("vite.config.")
        || trimmed.starts_with("next.config.")
        || trimmed.starts_with("eslint")
        || trimmed.starts_with("prettier")
        || is_test_config(file_name)
}

fn is_test_config(file_name: &str) -> bool {
    let trimmed = file_name.trim_start_matches('.');
    trimmed.starts_with("vitest")
        || trimmed.starts_with("jest")
        || trimmed.starts_with("playwright")
        || trimmed.starts_with("cypress")
}

fn is_entry_point(path: &Path) -> bool {
    let stem = path
        .file_stem()
        .and_then(|stem| stem.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if matches!(
        stem.as_str(),
        "main" | "index" | "app" | "_app" | "server" | "client"
    ) {
        return true;
    }
    path.components().any(|component| {
        component
            .as_os_str()
            .to_str()
            .is_some_and(|part| matches!(part, "app" | "pages"))
    })
}

/// Lockfile precedence follows the project runtime's existing installer
/// behavior (pnpm, then yarn, then npm), with Bun inserted before the npm
/// default and explicit npm lockfiles checked last.
fn detect_package_manager(root: &Path) -> (PackageManager, Option<&'static str>) {
    const LOCKFILES: [(&str, PackageManager); 6] = [
        ("pnpm-lock.yaml", PackageManager::Pnpm),
        ("yarn.lock", PackageManager::Yarn),
        ("bun.lockb", PackageManager::Bun),
        ("bun.lock", PackageManager::Bun),
        ("package-lock.json", PackageManager::Npm),
        ("npm-shrinkwrap.json", PackageManager::Npm),
    ];

    LOCKFILES
        .iter()
        .find(|(name, _)| root.join(name).is_file())
        .map(|(name, manager)| (*manager, Some(*name)))
        .unwrap_or((PackageManager::Npm, None))
}

fn package_manager_program(package_manager: PackageManager) -> &'static str {
    match package_manager {
        PackageManager::Pnpm => "pnpm",
        PackageManager::Npm => "npm",
        PackageManager::Yarn => "yarn",
        PackageManager::Bun => "bun",
    }
}

fn package_manager_name(package_manager: PackageManager) -> &'static str {
    match package_manager {
        PackageManager::Pnpm => "pnpm",
        PackageManager::Npm => "npm",
        PackageManager::Yarn => "yarn",
        PackageManager::Bun => "bun",
    }
}

#[cfg(test)]
mod workspace_input_tests {
    use super::*;
    use std::fs;

    #[test]
    fn missing_manifest_allows_detection_but_invalid_inputs_fail() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        assert!(read_package_json(root).unwrap().is_none());
        let manifest = root.join("package.json");
        fs::create_dir(&manifest).unwrap();
        assert!(detect_profile(root).is_err());
        fs::remove_dir(&manifest).unwrap();
        fs::File::create(&manifest)
            .unwrap()
            .set_len(10 * 1024 * 1024 + 1)
            .unwrap();
        assert!(read_workspace_text(root, &manifest)
            .unwrap_err()
            .to_string()
            .contains("10 MiB"));
    }

    #[cfg(unix)]
    #[test]
    fn manifest_links_cannot_read_external_or_protected_files() {
        use std::os::unix::fs::symlink;
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("project");
        fs::create_dir(&root).unwrap();
        let manifest = root.join("package.json");
        let external = dir.path().join("other.json");
        let protected = root.join(".env");
        for target in [&external, &protected] {
            fs::write(target, r#"{"scripts":{"test":"node --test"}}"#).unwrap();
            symlink(target, &manifest).unwrap();
            assert!(detect_profile(&root).is_err());
            fs::remove_file(&manifest).unwrap();
        }
        fs::hard_link(external, &manifest).unwrap();
        assert!(detect_profile(&root).is_err());
    }
}
