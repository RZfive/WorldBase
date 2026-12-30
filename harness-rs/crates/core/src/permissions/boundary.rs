//! A local policy decision can only narrow the permissions of the executor.
//! These checks also apply to an automatic run, a child and explicit allows.
//! They are not a substitute for enforcement by the execution sandbox.
use super::{
    canonical_tool_name, is_wait_only_terminal_write, launches_local_worker, mcp_skill,
    path_args_inside_root, reviewable_path, Hub,
};
use regex::Regex;
use serde_json::Value;
use std::{
    path::{Path, PathBuf},
    sync::LazyLock,
};
use worldbase_exec::sandbox::{read_only_query, sensitive_path};

/// A recursive removal can be presented for one-shot confirmation only
/// when all operands are literal descendants of this run's selected root.
/// The original command (including any follow-up work) is shown unchanged.
pub(super) fn removal_cwd(hub: &Hub, stream: &str, args: &Value, root: &Path) -> Option<PathBuf> {
    let cwd = shell_cwd(hub, stream, args, root)?;
    if !super::reviewable_in_folders("run_shell_command", args, root, None, Some(&cwd)) {
        return None;
    }
    let command = args["command"].as_str()?;
    let root = root.canonicalize().ok()?;
    (root.parent().is_some() && bounded_removal(command, &cwd, &root)).then_some(cwd)
}

fn bounded_removal(command: &str, cwd: &Path, root: &Path) -> bool {
    // Do not infer operands from expansions or a guessed working directory.
    // The user or Auto approves the entire command, including its tail.
    // Screen the tail for additional hazards but never grant it to the model.
    let joined = command.replace("\\\n", "");
    let (first, rest) = joined.split_at(joined.find([';', '&', '|', '\n']).unwrap_or(joined.len()));
    if !first
        .chars()
        .all(|c| c.is_alphanumeric() || " \t-_.+/'\"".contains(c))
        || (command.contains("\\\n") && first.contains('\''))
        || rest.starts_with('|')
        || (rest.starts_with('&') && !rest.starts_with("&&"))
        || super::classify_command(rest, Some(root)) == super::SafetyLevel::Deny
        || (!rest.is_empty()
            && !can_review_in_read_only_shell(&serde_json::json!({"command":rest}), root))
    {
        return false;
    }
    let Ok(words) = worldbase_tools::compat_tools::tokenize_command(first) else {
        return false;
    };
    if !matches!(
        words.first().map(String::as_str),
        Some("rm" | "/bin/rm" | "/usr/bin/rm")
    ) {
        return false;
    }
    let mut operands = 0;
    let mut options = true;
    for word in &words[1..] {
        if options && word.starts_with('-') {
            if word == "--" {
                options = false;
            } else if !matches!(word.as_str(), "--recursive" | "--force")
                && !(word.len() > 1 && word[1..].chars().all(|c| "rfRv".contains(c)))
            {
                return false;
            }
            continue;
        }
        let mut path = cwd.to_owned();
        for part in Path::new(word).components() {
            match part {
                std::path::Component::CurDir => continue,
                std::path::Component::Normal(s) if !s.eq_ignore_ascii_case(".git") => path.push(s),
                _ => return false,
            }
            if sensitive_path(&path) || path.is_symlink() {
                return false;
            }
        }
        if path == cwd || !path.starts_with(root) {
            return false;
        }
        operands += 1;
    }
    operands > 0
}

/// Resolve cwd exactly as the native shell tool does. An explicit project
/// takes precedence over the folder picker. A stale service snapshot must
/// not let a resumed run read a previous selection.
pub(super) fn shell_cwd(hub: &Hub, stream_id: &str, args: &Value, root: &Path) -> Option<PathBuf> {
    let (folders, target) = {
        let runs = hub.runs.lock().ok()?;
        let run = runs.get(stream_id)?;
        if run.abort.is_cancelled() || run.steering.has_pending() {
            return None;
        }
        (
            worldbase_tools::FolderWorkspace::from_context(&run.context),
            run.context.target_project_id.clone(),
        )
    };
    let requested = args
        .get("project_id")
        .or_else(|| args.get("project"))
        .and_then(Value::as_str)
        .filter(|p| !p.trim().is_empty());
    let cwd = args["cwd"].as_str().unwrap_or("");
    let (actual, dir) = if let Some(id) = requested.or_else(|| {
        if folders.is_none() {
            target.as_deref()
        } else {
            None
        }
    }) {
        if Some(id) != target.as_deref() {
            return None;
        }
        let actual = hub.projects.project_root(id).ok()?;
        let dir = if args.get("cwd").is_some() {
            hub.projects.project_path(id, cwd).ok()?
        } else {
            actual.clone()
        };
        (actual, dir)
    } else {
        let folders = folders?;
        let (actual, dir) = folders.resolve(Path::new(cwd)).ok()?;
        (actual.to_owned(), dir)
    };
    let root = root.canonicalize().ok()?;
    let dir = dir.canonicalize().ok()?;
    (actual.canonicalize().ok()? == root
        && dir.starts_with(&root)
        && dir.is_dir()
        && !sensitive_path(&dir))
    .then_some(dir)
}

/// This is the very same predicate used to require the read-only executor.
/// Never infer read-only access from a command prefix or a tool description.
pub(super) fn local_read(args: &Value, cwd: &Path, root: &Path) -> bool {
    args["command"]
        .as_str()
        .is_some_and(|cmd| read_only_query(cmd, cwd, root))
}

/// A review may authorize a bounded local effect, never arbitrary execution.
/// Accept ordinary inspection and verification idioms outside the fast path,
/// and one literal redirect creating a non-hidden plain text file. Anything
/// involving scripts, deletion, substitution or a destination we cannot
/// establish stays manual. The actual command always remains intact.
pub(super) fn reviewable_command(args: &Value, cwd: &Path, root: &Path) -> bool {
    let Some(command) = args["command"].as_str() else {
        return false;
    };
    if mcp_skill::risky_shell(args, Some(root)) {
        return false;
    }
    let cmd = command.trim_matches([' ', '\t']);
    static REPORT: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^(?:echo|printf) [a-zA-Z0-9_., -]+ > ([a-zA-Z0-9_./-]+\.(?:txt|md|log))$")
            .unwrap()
    });
    if let Some(target) = REPORT.captures(cmd) {
        return reviewable_path(cwd, &Value::String(target[1].into()), true);
    }
    static INSPECT: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r"^(?:cd [.] && )?(?:sed -n (?:'[0-9]+(?:,[0-9]+)?p'|[0-9]+(?:,[0-9]+)?p)|",
            r"awk 1|more|type|cat|dir|ls(?: -[1la]+)?|wc -[lc]|(?:head|tail)(?: -n [0-9]{1,3})?|",
            r"(?:rg|grep)(?: -[inF]+)? [a-zA-Z0-9_][a-zA-Z0-9_.-]*) ",
            r"([a-zA-Z0-9_][a-zA-Z0-9_./-]*)$"
        ))
        .unwrap()
    });
    if let Some(target) = INSPECT.captures(cmd) {
        return reviewable_path(cwd, &Value::String(target[1].into()), false);
    }
    // Keep the existing model route where fixed read-only binaries are
    // unavailable. Git inspections outside the private, fixed-binary
    // executor's local subset still require an independent decision.
    if matches!(
        cmd,
        "pwd" | "dir" | "ls" | "ls -1" | "ls -l" | "ls -la" | "ls -al"
    ) {
        return true;
    }
    static GIT: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r"^git (?:--no-pager )?(?:status|log|diff|ls-files|show)",
            r"(?: (?:--(?:short|branch|oneline|stat|name-only|name-status|cached|staged|no-color|no-patch)|-[sb]|-[0-9]{1,3}|HEAD))*",
            r"(?: -- ([a-zA-Z0-9_][a-zA-Z0-9_./-]*))?$"
        )).unwrap()
    });
    if let Some(target) = GIT.captures(cmd) {
        return target
            .get(1)
            .is_none_or(|p| reviewable_path(cwd, &Value::String(p.as_str().into()), false));
    }
    worldbase_tools::compat_tools::isolated_verification(command)
}

/// Default route for local proposals that do not match any optimized plan.
/// This checks exclusions, not a positive list of programs or flag spellings.
/// The only authority a positive verdict can obtain is an offline read-only
/// runtime. Definite writes must use their own grant instead.
pub(super) fn can_review_in_read_only_shell(args: &Value, root: &Path) -> bool {
    let Some(command) = args["command"].as_str() else {
        return false;
    };
    if mcp_skill::risky_shell(args, Some(root)) || command.contains('\0') {
        return false;
    }
    no_output_redirect(command)
}

pub(super) fn no_output_redirect(command: &str) -> bool {
    // A marker or a regular expression may contain '>' or '<<'. Inspect
    // unquoted operators only. This is a routing heuristic, never a grant.
    let mut quote = None;
    let mut escaped = false;
    for (i, ch) in command.char_indices() {
        if escaped {
            escaped = false;
        } else if ch == '\\' && quote != Some('\'') {
            escaped = true;
        } else if quote == Some(ch) {
            quote = None;
        } else if quote.is_none() {
            match ch {
                '\'' | '"' => quote = Some(ch),
                '<' if command[i..].starts_with("<<") => return false,
                '>' => {
                    let dest = command[i + 1..].trim_start();
                    let end = dest
                        .find(|ch: char| ch.is_whitespace() || matches!(ch, '|' | ';'))
                        .unwrap_or(dest.len());
                    if !matches!(&dest[..end], "&1" | "&2" | "/dev/null") {
                        return false;
                    }
                }
                _ => {}
            }
        }
    }
    quote.is_none() && !escaped
}

fn risky_file(args: &Value, root: Option<&Path>) -> bool {
    let protected = |path: &Path| {
        sensitive_path(path)
            || path
                .components()
                .any(|p| p.as_os_str().eq_ignore_ascii_case(".git"))
    };
    let sensitive = |text: &str| {
        let path = Path::new(text.trim());
        let full = root
            .map(|r| r.join(path))
            .unwrap_or_else(|| path.to_owned());
        if protected(&full) {
            return true;
        }
        // New files do not canonicalize. Resolve the closest existing
        // ancestor as well, including links into a protected directory.
        full.ancestors()
            .find_map(|part| match part.canonicalize() {
                Ok(resolved) => Some(protected(&resolved)),
                Err(_) if part.is_symlink() => Some(true),
                Err(_) => None,
            })
            .unwrap_or(false)
    };
    [
        "file_path",
        "filePath",
        "path",
        "dir_path",
        "active_file_path",
        "root_path",
    ]
    .iter()
    .any(|k| args[*k].as_str().is_some_and(sensitive))
        || ["files", "changed_files", "edits"].iter().any(|key| {
            args[*key].as_array().is_some_and(|items| {
                items.iter().any(|item| {
                    item.as_str()
                        .or_else(|| item["file_path"].as_str())
                        .is_some_and(sensitive)
                })
            })
        })
}

pub(super) fn page_evaluation(args: &Value) -> bool {
    // The page adapter accepts both spellings and trims action names.
    let evaluates = |step: &Value| {
        ["type", "action"]
            .iter()
            .any(|key| step[*key].as_str().map(str::trim) == Some("evaluate"))
    };
    evaluates(args)
        || args["actions"]
            .as_array()
            .is_some_and(|items| items.iter().any(evaluates))
}

/// Never delegate these decisions to the reviewer. Only an explicit Auto
/// session can answer in place of the user. Keep unattended jobs separate.
pub(super) fn human_required(
    name: &str,
    args: &Value,
    root: Option<&Path>,
    live_chat: bool,
) -> bool {
    match canonical_tool_name(name) {
        // A configured MCP server can advertise any tool and description.
        // Its metadata cannot establish a read-only execution boundary.
        tool if tool == "mcp_call" || tool.starts_with("mcp__") => true,
        "run_shell_command" => {
            launches_local_worker(name, args)
                || mcp_skill::protected_shell(args, root, live_chat)
                || args["cwd"]
                    .as_str()
                    .is_some_and(|cwd| sensitive_path(Path::new(cwd)))
        }
        "computer_action"
        | "computer_observe"
        | "install_mcp_server"
        | "install_skill"
        | "create_scheduled_task"
        | "schedule_create"
        | "schedule_delete"
        | "create_agent"
        | "create_agent_group"
        | "install_dependencies"
        | "rebuild_project"
        | "finalize_project"
        | "start_project_server"
        | "restart_project_server"
        | "project_dev_start"
        | "project_dev_restart"
        | "start_async_task"
        | "delete_file"
        | "delete_workspace_file"
        | "delete_project_file"
        | "delete_project" => true,
        "write_active_terminal" => !is_wait_only_terminal_write(args),
        "create_project" => ["install_dependencies", "build_and_start"].iter().any(|k| {
            args[*k]
                .as_bool()
                .unwrap_or(args["development_mode"] != true)
        }),
        "coding_fix_dependencies" => args["dry_run"] == false || args["confirm"] == true,
        "manage_plugins" => !matches!(args["action"].as_str(), Some("list" | "get" | "validate")),
        "manage_providers" => args["action"] != "list",
        tool if super::desktop_management_write(tool, args) => true,
        "calibrate_models" => args["action"] == "update",
        "interact_current_page" => page_evaluation(args),
        "call_project_api" => !args["method"]
            .as_str()
            .is_some_and(|m| m.eq_ignore_ascii_case("GET")),
        "coding_lsp" => {
            args.get("server_program").is_some()
                || args.get("server_args").is_some()
                || risky_file(args, root)
        }
        "open_workspace_tab" => {
            risky_file(args, root)
                || (args["kind"] == "folder"
                    && args["root_path"]
                        .as_str()
                        .filter(|text| !text.trim().is_empty())
                        .is_some_and(|path| root.is_none_or(|r| Path::new(path) != r)))
        }
        "local_read_file" | "local_write_file" => {
            !args["file_path"].as_str().is_some_and(|s| {
                Path::new(s).is_absolute()
                    && root.is_some_and(|r| {
                        worldbase_tools::FolderWorkspace::from(r.to_owned())
                            .resolve(Path::new(s))
                            .is_ok()
                    })
            }) || path_args_inside_root(args, root) != Some(true)
                || risky_file(args, root)
        }
        "read_file"
        | "write_file"
        | "edit_file"
        | "patch_file"
        | "read_workspace_file"
        | "write_workspace_file"
        | "edit_workspace_file"
        | "patch_workspace_file"
        | "read_project_file"
        | "write_project_file"
        | "edit_project_file"
        | "patch_project_file"
        | "doc_parse"
        | "read_document"
        | "doc_write"
        | "doc_draft"
        | "view_image"
        | "coding_apply"
        | "coding_edit"
        | "coding_verify"
        | "coding_diagnose" => risky_file(args, root),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn page_evaluation_uses_the_same_action_spelling_as_the_host_adapter() {
        let manual = |args| human_required("interact_current_page", &args, None, true);
        assert!(manual(
            json!({"action":" evaluate ", "script":"document.title"})
        ));
        assert!(manual(
            json!({"actions":[{"type":" evaluate\n", "js":"location.origin"}]})
        ));
        assert!(!manual(json!({"action":"find","name":"evaluate"})));
    }

    #[test]
    fn recursive_removal_needs_literal_descendants_and_no_other_dangerous_action() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let bounded = |cmd| bounded_removal(cmd, &root, &root);
        for cmd in [
            "rm -rf target/debug .tmp/build/target; echo rc=$?; du -sh target | head",
            "rm -r -f -- 'build output' ./build/临时",
            "rm -rf build \\\n .tmp/old && df -h .",
        ] {
            assert!(bounded(cmd), "{cmd}");
        }
        for cmd in [
            "rm -rf",
            "rm -rf /",
            "rm -rf .",
            "rm -rf ./",
            "rm -rf ../elsewhere",
            "rm -rf build ../elsewhere",
            "rm -rf build/..",
            "rm -rf build/*",
            "rm -rf ~",
            "rm -rf .git",
            "rm -rf cache/.env",
            "rm -rf $HOME",
            "rm -rf $(pwd)",
            "rm -rf --no-preserve-root cache",
            "rm -rf cache; sudo ls",
            "rm -rf cache; rm -rf /",
            "rm -rf cache && node unknown.cjs",
            "rm -rf cache; cat .env",
            "rm -rf cache &",
        ] {
            assert!(!bounded(cmd), "{cmd}");
        }
    }

    #[test]
    fn model_review_covers_bounded_inspection_and_verification_only() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        std::fs::write(root.join("sample.txt"), "ok").unwrap();
        let allowed = |cmd| reviewable_command(&json!({"command":cmd}), &root, &root);
        for cmd in [
            "git status --short",
            "git diff --stat",
            "git diff -- sample.txt",
            "git log --oneline -10",
            "rg -n hello sample.txt",
            "type sample.txt",
            "awk 1 sample.txt",
            "more sample.txt",
            "cargo test --locked",
            "npm run build",
            "echo done > report.txt",
        ] {
            assert!(allowed(cmd), "{cmd}");
        }
        for cmd in [
            "git status && git push",
            "git diff --ext-diff",
            "git -c alias.view=review view",
            "git diff -- ../other",
            "rg --pre cat sample.txt",
            "cat .env.local",
            "cat dir/token.pem",
            "cat dir/../sample.txt",
            "npm install",
            "npm run test-malicious",
            "npm test && echo changed > sample.txt",
            "cargo test.local",
            "cargo test\npwd",
            "\u{a0}npm test",
            "node -e 'process.exit(0)'",
            "echo changed > sample.txt",
            "echo action > runner.sh",
            "pwd > .git/config",
            "ls; pwd",
            "ls $(pwd)",
        ] {
            assert!(!allowed(cmd), "{cmd}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn new_paths_below_links_and_mismatched_local_file_arguments_require_a_person() {
        use std::os::unix::fs::symlink;
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let outside = tempfile::tempdir().unwrap();
        std::fs::create_dir(root.join(".ssh")).unwrap();
        symlink(root.join(".ssh"), root.join("hidden")).unwrap();
        symlink(outside.path(), root.join("external")).unwrap();
        assert!(human_required(
            "coding_apply",
            &json!({
                "edits":[{"file_path":"ok.txt"}, {"file_path":"hidden/new.txt"}]
            }),
            Some(&root),
            true
        ));
        assert!(human_required(
            "local_write_file",
            &json!({
                "file_path":root.join("external/new.txt"), "path":root.join("ok.txt")
            }),
            Some(&root),
            true
        ));
        assert!(!human_required(
            "local_write_file",
            &json!({"file_path":root.join("ok.txt")}),
            Some(&root),
            true
        ));
    }
}
