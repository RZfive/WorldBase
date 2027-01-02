//! Reduce successful native activity to a very small vocabulary. Never copy
//! a command string, a path or output into memory. All approval, exit and
//! wrapper checks use the executor's own verification gate first.
use super::{coding_verification_passed, is_coding_mutation_tool, is_coding_verification_tool};
use serde_json::Value;
use sha2::{Digest, Sha256};
use worldbase_memory::{WorkCheck, WorkStep};

#[derive(Default)]
pub(super) struct Trace {
    steps: Vec<WorkStep>,
    changed_paths: Vec<String>,
    invalid: bool,
    // During this turn only. A failed check must be repeated with exactly
    // the same tool and arguments after a repair, on the final edit.
    attempts: Vec<Attempt>,
    edit: u32,
}

struct Attempt {
    command: [u8; 32],
    check: WorkCheck,
    failed_before_edit: bool,
    failed_after: u32,
    passed_after: Option<u32>,
}

fn command_fingerprint(name: &str, args: &Value) -> [u8; 32] {
    let mut digest = Sha256::new();
    digest.update(name.as_bytes());
    digest.update([0]);
    digest.update(args.to_string().as_bytes());
    digest.finalize().into()
}

// Only a completed, unambiguous failed verification qualifies. Approval
// denials, cancellations, background launches and malformed tool output
// cannot be turned into evidence by a later successful command.
fn completed_failure(content: &str) -> bool {
    let Ok(value) = serde_json::from_str::<Value>(content) else {
        return false;
    };
    if ["cancelled", "timedOut", "timed_out", "denied", "aborted"]
        .iter()
        .any(|key| value.get(key).is_some_and(|flag| flag != false))
        || value.get("status").is_some_and(|s| {
            !matches!(
                s.as_str(),
                Some("failed" | "exited" | "done" | "finished" | "completed")
            )
        })
        || ["passed", "success"]
            .iter()
            .any(|k| value.get(k).is_some_and(|v| v != false))
    {
        return false;
    }
    let mut found = false;
    for key in ["exitCode", "exit_code"] {
        if let Some(code) = value.get(key) {
            if !matches!(code.as_i64(), Some(1..=125)) {
                return false;
            }
            found = true;
        }
    }
    found
}

/// This is a learning boundary. Tools may legitimately operate on a
/// different project, but such a trace cannot describe this project's checks.
pub(super) fn belongs_to_project(
    ctx: &worldbase_protocol::types::ChatRunContext,
    args: &Value,
) -> bool {
    if ctx.memory_project().is_none()
        || !ctx.additional_workspace_roots.is_empty()
        || ["local_access", "localAccess", "external"]
            .iter()
            .any(|k| args.get(k).is_some_and(|v| v != false))
    {
        return false;
    }
    for key in [
        "project_id",
        "projectId",
        "target_project_id",
        "targetProjectId",
    ] {
        if let Some(value) = args.get(key).filter(|v| !v.is_null()) {
            if value.as_str().is_none() || value.as_str() != ctx.target_project_id.as_deref() {
                return false;
            }
        }
    }
    for key in [
        "cwd",
        "path",
        "file_path",
        "filePath",
        "directory",
        "root",
        "workspace_root",
        "workspaceRoot",
        "destination",
        "source",
    ] {
        let Some(path) = args.get(key).and_then(Value::as_str) else {
            continue;
        };
        if path.starts_with('~') || path.split(['/', '\\']).any(|part| part == "..") {
            return false;
        }
        let path = std::path::Path::new(path);
        if path.is_absolute()
            && !ctx
                .workspace_root
                .as_ref()
                .is_some_and(|root| !root.is_empty() && path.starts_with(root))
        {
            return false;
        }
    }
    true
}

/// A status such as "completed" can describe the wrapper. Require an
/// affirmative execution verdict, and reject contradictory child outcomes.
fn confirmed_success(content: &str) -> bool {
    let Ok(value) = serde_json::from_str::<Value>(content) else {
        return false;
    };
    fn affirmative(v: &Value) -> bool {
        ["exitCode", "exit_code"]
            .iter()
            .any(|k| v[k].as_i64() == Some(0))
            || v["passed"] == true
            || v["success"] == true
    }
    fn contradictory(v: &Value) -> bool {
        [
            "denied",
            "aborted",
            "cancelled",
            "timedOut",
            "timed_out",
            "skipped",
            "background",
        ]
        .iter()
        .any(|k| v.get(k).is_some_and(|f| f != false))
            || ["passed", "success"]
                .iter()
                .any(|k| v.get(k).is_some_and(|f| f != true))
            || ["exitCode", "exit_code"]
                .iter()
                .any(|k| v.get(k).is_some_and(|f| f.as_i64() != Some(0)))
    }
    if contradictory(&value) {
        return false;
    }
    let mut confirmed = affirmative(&value);
    for child in ["outcomes", "workspaces"] {
        let Some(children) = value.get(child) else {
            continue;
        };
        let Some(rows) = children.as_array().filter(|rows| !rows.is_empty()) else {
            return false;
        };
        if !rows.iter().all(|v| affirmative(v) && !contradictory(v)) {
            return false;
        }
        confirmed = true;
    }
    confirmed
}

impl Trace {
    pub(super) fn record(
        &mut self,
        name: &str,
        args: &Value,
        content: &str,
        failed: bool,
        native: bool,
    ) {
        if self.invalid || name.starts_with("memory_") {
            return;
        }
        if !native || matches!(name, "spawn_subagents" | "spawn_subagentstasks") {
            self.invalid = true;
            return;
        }
        let step = if is_coding_verification_tool(name, args) {
            let Some(check) = verified_check(name, args) else {
                self.invalid = true;
                return;
            };
            let command = command_fingerprint(name, args);
            let attempt = self
                .attempts
                .iter_mut()
                .find(|entry| entry.command == command);
            if !coding_verification_passed(failed, content) || !confirmed_success(content) {
                if !completed_failure(content) {
                    self.invalid = true;
                } else if let Some(entry) = attempt {
                    entry.failed_after = self.edit;
                    entry.passed_after = None;
                } else if self.attempts.len() < 8 {
                    self.attempts.push(Attempt {
                        command,
                        check,
                        failed_before_edit: self.edit == 0,
                        failed_after: self.edit,
                        passed_after: None,
                    });
                } else {
                    self.invalid = true;
                }
                return;
            }
            if let Some(entry) = attempt.filter(|entry| entry.failed_after < self.edit) {
                entry.passed_after = Some(self.edit);
            }
            WorkStep::Check(check)
        } else if failed {
            self.invalid = true;
            return;
        } else if is_coding_mutation_tool(name) {
            self.edit = self.edit.saturating_add(1);
            if let Some(path) = ["file_path", "filePath", "path"]
                .iter()
                .find_map(|k| args[k].as_str())
            {
                if path.len() <= 512
                    && self.changed_paths.len() < 20
                    && !self.changed_paths.iter().any(|p| p == path)
                {
                    self.changed_paths.push(path.to_string());
                }
            }
            // A check made before the final mutation is never evidence for it.
            self.steps.retain(|s| !matches!(s, WorkStep::Check(_)));
            match name {
                "install_dependencies" => WorkStep::Dependencies,
                "delete_project_file"
                | "delete_workspace_file"
                | "delete_file"
                | "create_project"
                | "finalize_project" => {
                    self.invalid = true;
                    return;
                }
                _ => WorkStep::Edit,
            }
        } else {
            match name {
                "search_workspace"
                | "search_files"
                | "search_project_files"
                | "coding_search"
                | "list_project_files"
                | "list_workspace_files"
                | "list_directory" => WorkStep::Locate,
                "read_file"
                | "read_project_file"
                | "read_workspace_file"
                | "coding_read"
                | "local_read_file"
                | "coding_inspect" => WorkStep::Read,
                "run_shell_command"
                | "run_workspace_command"
                | "run_project_command"
                | "execute_command"
                | "local_run_command" => {
                    // Unknown shell commands can mutate state or launch background jobs.
                    self.invalid = true;
                    return;
                }
                _ => return,
            }
        };
        if matches!(step, WorkStep::Locate | WorkStep::Read) && self.steps.contains(&step) {
            return;
        }
        if self.steps.last() != Some(&step) {
            if self.steps.len() == 12 {
                self.invalid = true;
                return;
            }
            self.steps.push(step);
        }
    }

    pub(super) fn checked_paths(&self) -> &[String] {
        if self.verified().is_empty() {
            &[]
        } else {
            &self.changed_paths
        }
    }

    /// Only communicate the verification family and the stage at which it
    /// first failed. Keep the command fingerprint and all arguments in RAM.
    pub(super) fn recoveries(&self) -> Vec<(WorkCheck, bool)> {
        if self.verified().is_empty() {
            return vec![];
        }
        let mut result = Vec::new();
        for attempt in &self.attempts {
            let signal = (attempt.check, attempt.failed_before_edit);
            if !result.contains(&signal) {
                result.push(signal);
            }
        }
        result
    }

    pub(super) fn verified(&self) -> &[WorkStep] {
        if self.invalid
            || self
                .attempts
                .iter()
                .any(|attempt| attempt.passed_after != Some(self.edit))
            || !matches!(self.steps.last(), Some(WorkStep::Check(_)))
        {
            return &[];
        }
        &self.steps
    }
}

fn verified_check(name: &str, args: &Value) -> Option<WorkCheck> {
    match name {
        "coding_verify" => return Some(WorkCheck::Project),
        "rebuild_project" => return Some(WorkCheck::Rebuild),
        _ => {}
    }
    let command = args.get("command").or_else(|| args.get("cmd"))?.as_str()?;
    if command.contains(['&', '|', ';', '\n', '\r', '$', '>', '<', '\x60'])
        || args["background"] == true
    {
        return None;
    }
    let words: Vec<_> = command.split_whitespace().collect();
    if words.iter().any(|s| {
        matches!(
            s.trim_matches(['\'', '"'])
                .split('=')
                .next()
                .unwrap_or_default(),
            "--no-run"
                | "--skip-tests"
                | "--watch"
                | "--watchAll"
                | "--if-present"
                | "--passWithNoTests"
                | "--test-only"
                | "--list"
                | "--listTests"
                | "--list-tests"
                | "--dry-run"
                | "--collect-only"
                | "--help"
                | "-h"
                | "--version"
                | "-V"
        )
    }) {
        return None;
    }
    // Only consume a literal package directory or one explicitly named
    // workspace. Don't persist it. Ambiguous selectors and path escapes
    // must not count as independent successes in this project.
    if words.iter().skip(1).any(|word| {
        let raw = word
            .split_once('=')
            .map_or(*word, |(_, v)| v)
            .trim_matches(['\'', '"']);
        raw.starts_with(['/', '~', '\\'])
            || raw.as_bytes().get(1) == Some(&b':')
            || raw.split(['/', '\\']).any(|s| s == "..")
    }) {
        return None;
    }
    let mut words = words.as_slice();
    let scoped;
    if let [program @ ("pnpm" | "npm"), flag @ ("--dir" | "-C" | "--prefix" | "--workspace" | "-w"), path, rest @ ..] =
        words
    {
        if (*program == "pnpm") != matches!(*flag, "--dir" | "-C")
            || path.starts_with('-')
            || path.is_empty()
            || !path
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"@-._/".contains(&b))
        {
            return None;
        }
        scoped = std::iter::once(*program)
            .chain(rest.iter().copied())
            .collect::<Vec<_>>();
        words = &scoped;
    }
    // Match known leading verbs only. Never infer "tests passed" from a
    // filename or an argument to an unrelated binary.
    match words {
        ["cargo", "test", ..] => Some(WorkCheck::CargoTest),
        ["cargo", "check", ..] => Some(WorkCheck::CargoCheck),
        ["cargo", "build", ..] => Some(WorkCheck::CargoBuild),
        ["cargo", "clippy", ..] => Some(WorkCheck::Clippy),
        ["flutter", "test", ..] => Some(WorkCheck::FlutterTest),
        ["dart", "analyze", ..] => Some(WorkCheck::DartAnalyze),
        ["go", "test", ..] => Some(WorkCheck::GoTest),
        ["pytest", ..] | ["python" | "python3", "-m", "pytest", ..] => Some(WorkCheck::Pytest),
        ["node", "--test", ..] => Some(WorkCheck::NodeTest),
        ["pnpm", "test", ..] | ["pnpm", "run", "test", ..] => Some(WorkCheck::PnpmTest),
        ["npm", "test", ..] | ["npm", "run", "test", ..] => Some(WorkCheck::NpmTest),
        ["yarn", "test", ..] => Some(WorkCheck::YarnTest),
        ["bun", "test", ..] => Some(WorkCheck::BunTest),
        ["pnpm", "build", ..] | ["pnpm", "run", "build", ..] => Some(WorkCheck::PnpmBuild),
        ["npm", "run", "build", ..] => Some(WorkCheck::NpmBuild),
        ["pnpm", "typecheck", ..] | ["pnpm", "run", "typecheck", ..] => {
            Some(WorkCheck::PnpmTypecheck)
        }
        ["npm", "run", "typecheck", ..] => Some(WorkCheck::NpmTypecheck),
        ["pnpm", "lint", ..] | ["pnpm", "run", "lint", ..] => Some(WorkCheck::PnpmLint),
        ["npm", "run", "lint", ..] => Some(WorkCheck::NpmLint),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn sample() -> Trace {
        let mut trace = Trace::default();
        trace.record("read_file", &json!({}), "source", false, true);
        trace.record("edit_file", &json!({}), "ok", false, true);
        trace
    }

    #[test]
    fn checks_must_finish_successfully_after_the_last_edit() {
        let mut trace = sample();
        let args = json!({"cmd":"cargo test -p private_package"});
        trace.record(
            "local_run_command",
            &args,
            r#"{"exitCode":0,"status":"exited"}"#,
            false,
            true,
        );
        assert_eq!(
            trace.verified(),
            [
                WorkStep::Read,
                WorkStep::Edit,
                WorkStep::Check(WorkCheck::CargoTest)
            ]
        );
        trace.record("write_file", &json!({}), "ok", false, true);
        assert!(trace.verified().is_empty());
        trace.record(
            "coding_verify",
            &json!({}),
            r#"{"passed":true}"#,
            false,
            true,
        );
        assert_eq!(
            trace.verified(),
            [
                WorkStep::Read,
                WorkStep::Edit,
                WorkStep::Check(WorkCheck::Project)
            ]
        );
    }

    #[test]
    fn a_repair_requires_the_same_check_after_the_final_mutation() {
        let mut trace = sample();
        let args = json!({"cmd":"cargo test -p network","cwd":"fixture"});
        let fail = r#"{"exitCode":101,"status":"exited"}"#;
        let pass = r#"{"exitCode":0,"status":"exited"}"#;
        trace.record("local_run_command", &args, fail, true, true);
        trace.record("local_run_command", &args, pass, false, true);
        assert!(
            trace.verified().is_empty(),
            "a flaky retry is not a learned repair"
        );
        trace.record("edit_file", &json!({}), "ok", false, true);
        trace.record(
            "local_run_command",
            &json!({"cmd":"cargo test -p other","cwd":"fixture"}),
            pass,
            false,
            true,
        );
        trace.record(
            "local_run_command",
            &json!({"cmd":"cargo test -p network","cwd":"other"}),
            pass,
            false,
            true,
        );
        assert!(trace.verified().is_empty());
        trace.record("local_run_command", &args, pass, false, true);
        assert_eq!(
            trace.verified(),
            [
                WorkStep::Read,
                WorkStep::Edit,
                WorkStep::Check(WorkCheck::CargoTest)
            ]
        );
        trace.record("edit_file", &json!({}), "ok", false, true);
        trace.record(
            "coding_verify",
            &json!({}),
            r#"{"passed":true}"#,
            false,
            true,
        );
        assert!(trace.verified().is_empty());
        assert!(trace.recoveries().is_empty());
        trace.record("local_run_command", &args, pass, false, true);
        assert_eq!(trace.verified().len(), 4);
        assert_eq!(trace.recoveries(), vec![(WorkCheck::CargoTest, false)]);
        let mut first = Trace::default();
        first.record("local_run_command", &args, fail, true, true);
        first.record("edit_file", &json!({}), "ok", false, true);
        first.record("local_run_command", &args, pass, false, true);
        assert_eq!(first.recoveries(), vec![(WorkCheck::CargoTest, true)]);
    }

    #[test]
    fn a_cancelled_or_ambiguous_failure_never_becomes_a_learned_repair() {
        let args = json!({"cmd":"cargo test"});
        for failure in [
            r#"{"cancelled":true,"exitCode":1}"#,
            r#"{"exitCode":1,"success":true}"#,
            r#"{"status":"started","exitCode":1}"#,
            r#"{"exitCode":130}"#,
            "failed",
        ] {
            let mut trace = sample();
            trace.record("local_run_command", &args, failure, true, true);
            trace.record("edit_file", &json!({}), "ok", false, true);
            trace.record("local_run_command", &args, r#"{"exitCode":0}"#, false, true);
            assert!(trace.verified().is_empty(), "{failure}");
        }
    }

    #[test]
    fn named_workspaces_do_not_expose_paths_or_mix_projects() {
        use worldbase_protocol::types::ChatRunContext;
        let ctx = ChatRunContext {
            target_project_id: Some("here".into()),
            workspace_root: Some("/dir/app".into()),
            ..Default::default()
        };
        assert!(belongs_to_project(
            &ctx,
            &json!({"cwd":"apps/a","project_id":"here"})
        ));
        for args in [
            json!({"cwd":"../sibling"}),
            json!({"local_access":true}),
            json!({"filePath":"/dir/app-copy/x"}),
            json!({"projectId":"elsewhere"}),
        ] {
            assert!(!belongs_to_project(&ctx, &args));
        }
        let mut trace = sample();
        trace.record(
            "run_shell_command",
            &json!({"command":"pnpm --dir apps/client run typecheck"}),
            r#"{"exitCode":0}"#,
            false,
            true,
        );
        assert_eq!(
            trace.verified().last(),
            Some(&WorkStep::Check(WorkCheck::PnpmTypecheck))
        );
        for command in [
            "pnpm --dir ../x test",
            "pnpm --filter '*' test",
            "cargo test --manifest-path=/other/Cargo.toml",
            "pnpm -C /tmp test",
            "npm --prefix local run test:watch",
        ] {
            assert_eq!(
                verified_check("run_shell_command", &json!({"command":command})),
                None,
                "{command}"
            );
        }
    }

    #[test]
    fn launches_output_and_wrappers_do_not_prove_completion() {
        for (cmd, result, failed, native) in [
            ("cargo test", r#"{"exitCode":0}"#, false, false),
            ("cargo test", r#"{"exitCode":0}"#, true, true),
            (
                "cargo test",
                r#"{"exitCode":1,"success":true}"#,
                false,
                true,
            ),
            (
                "cargo test",
                r#"{"exitCode":0,"cancelled":true}"#,
                false,
                true,
            ),
            (
                "cargo test",
                r#"{"status":"started","success":true}"#,
                false,
                true,
            ),
            ("cargo test", "all tests passed", false, true),
            ("cargo test", r#"{"status":"completed"}"#, false, true),
            ("cargo test", r#"{"denied":true,"exitCode":0}"#, false, true),
            (
                "cargo test",
                r#"{"exitCode":0,"outcomes":[{"passed":false}]}"#,
                false,
                true,
            ),
            (
                "cargo test",
                r#"{"exitCode":0,"workspaces":[{"passed":true,"exitCode":101}]}"#,
                false,
                true,
            ),
            ("cargo test --no-run", r#"{"exitCode":0}"#, false, true),
            ("cargo test '--no-run'", r#"{"exitCode":0}"#, false, true),
            ("pnpm test --watch=true", r#"{"exitCode":0}"#, false, true),
            ("pytest --collect-only", r#"{"exitCode":0}"#, false, true),
            ("echo cargo test", r#"{"exitCode":0}"#, false, true),
            ("pnpm test || true", r#"{"exitCode":0}"#, false, true),
        ] {
            let mut trace = sample();
            trace.record(
                "run_shell_command",
                &json!({"command":cmd}),
                result,
                failed,
                native,
            );
            assert!(trace.verified().is_empty(), "{cmd} {result}");
            trace.record(
                "coding_verify",
                &json!({}),
                r#"{"passed":true}"#,
                false,
                true,
            );
            assert!(
                trace.verified().is_empty(),
                "ambiguous execution {cmd} must invalidate trace"
            );
        }
    }
}
