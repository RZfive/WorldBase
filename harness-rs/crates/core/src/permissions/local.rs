//! Select the environment *before* approval. A text match can request an
//! environment but never authorize it. No execution failure changes this plan.
use super::{
    ask_host, boundary, launches_local_worker, mcp_skill, normalize_program_name,
    split_shell_segments, AskPolicy, ExecutionScope, Hub, MAX_REVIEW_BYTES,
};
use regex::Regex;
use serde_json::{json, Value};
use std::{path::Path, sync::LazyLock};
use tokio_util::sync::CancellationToken;
use worldbase_exec::sandbox;
use worldbase_tools::compat_tools::{isolated_verification, tokenize_command};

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Environment {
    Inspection,
    Workspace,
    Local,
}

/// These are hints for choosing a more useful execution environment. Unknown
/// programs can write in the project; a user may grant a native step to any
/// tool, including a script with dependencies we cannot infer.
fn environment(command: &str) -> Environment {
    let mut target = Environment::Inspection;
    for segment in split_shell_segments(command) {
        let Ok(words) = tokenize_command(&segment) else {
            target = target.max(Environment::Workspace);
            continue;
        };
        let words = words.iter().map(String::as_str).collect::<Vec<_>>();
        let mut argv = words.as_slice();
        loop {
            match argv {
                ["command" | "env" | "/usr/bin/env" | "--" | "then" | "do" | "else", rest @ ..] => {
                    argv = rest
                }
                [arg, rest @ ..]
                    if arg.split_once('=').is_some_and(|(k, _)| {
                        !k.is_empty() && k.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_')
                    }) =>
                {
                    argv = rest
                }
                _ => break,
            }
        }
        let Some((program, args)) = argv.split_first() else {
            target = target.max(Environment::Workspace);
            continue;
        };
        let program = normalize_program_name(program);
        let effect = match program.as_str() {
            "git" => {
                let mut args = args;
                while let ["-C", _, tail @ ..] | ["--no-pager" | "--literal-pathspecs", tail @ ..] =
                    args
                {
                    args = tail;
                }
                match args {
                    ["status" | "show" | "log" | "diff" | "describe" | "blame" | "ls-files"
                    | "rev-parse" | "rev-list" | "shortlog" | "reflog" | "version"
                    | "--version", ..]
                    | ["branch" | "remote" | "tag"]
                    | ["branch", "--show-current"] => Environment::Inspection,
                    _ => Environment::Local,
                }
            }
            "curl" | "wget" | "ssh" | "scp" | "rsync" | "sftp" => Environment::Local,
            "npm" | "pnpm" | "yarn" | "bun" | "pip" | "pip3" | "cargo" | "uv"
                if matches!(
                    args,
                    [
                        "install" | "ci" | "i" | "add" | "fetch" | "update" | "publish",
                        ..
                    ]
                ) =>
            {
                Environment::Local
            }
            "cd" | "echo" | "printf" | "ls" | "file" | "head" | "tail" | "find" | "stat" | "wc"
            | "cat" | "du" | "df" | "ps" | "which" | "pwd" | "date" | "sort" | "uniq" | "cut"
            | "xargs" | "rg" | "grep" | "true" | "false" | "uname" | "whoami" => {
                Environment::Inspection
            }
            _ if matches!(args, ["--version"] | ["--help"]) => Environment::Inspection,
            _ => Environment::Workspace,
        };
        target = target.max(effect);
    }
    if target == Environment::Inspection && !boundary::no_output_redirect(command) {
        return Environment::Workspace;
    }
    target
}

fn needs_person(command: &str, cwd: &Path, native: bool) -> bool {
    static PERSONAL: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
        r"(?i)(?:^|[\s;&|/\\])(?:rm|rmdir|del|unlink|shred|erase|sudo|su|doas|chmod|chown|security|reg|schtasks|printenv|kill|pkill|shutdown)(?:\s|$)|",
        r"\b(?:reset\s+--hard|clean\s+-\w*f|credential(?:-store)?|send-pack|push\b[^;&|]*\s[+:])|",
        r"(?:^|\s)(?:--force(?:-with-lease)?|--mirror|--delete|--no-verify|--exec-path|--config-env)(?:=|\s|$)|",
        r"(?:\.env\b|\.ssh\b|\.aws\b|\.gnupg\b|\.git[/\\](?:config|hooks)|id_rsa|id_ed25519|credentials|password|passwd|secret|api[_-]?key|token\b|authorization|密钥|私钥|密码|口令)"
    )).unwrap()
    });
    // In an offline workspace, -f is often a test or config-file flag, and
    // env can set a variable for a test runner. Send the full invocation to
    // review. Keep native force flags and host environment access protected.
    static HOST: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)(?:^|[\s;&|/\\])(?:env|-f)(?:=|\s|$)").unwrap());
    sandbox::sensitive_path(cwd) || PERSONAL.is_match(command) || (native && HOST.is_match(command))
}

/// Exclude only a redundant, literal cd to this verified working directory
/// from keyword checks. Never rewrite the action sent to review or execution.
fn at_root<'a>(command: &'a str, cwd: &Path, root: Option<&Path>) -> Option<&'a str> {
    if !cfg!(unix) || Some(cwd) != root || sandbox::sensitive_path(cwd) {
        return None;
    }
    let mut cmd = command.trim_matches([' ', '\t']);
    if let Some(rest) = cmd.strip_prefix("cd ") {
        let (path, action) = rest.split_once("&&")?;
        let path = path.trim_matches([' ', '\t']);
        let dir = cwd.to_str()?;
        if !dir
            .chars()
            .all(|c| c.is_alphanumeric() || "/._-+ ".contains(c))
            || !(path == format!("'{dir}'")
                || path == format!("\"{dir}\"")
                || (!dir.contains(' ') && path == dir))
        {
            return None;
        }
        cmd = action.trim_start_matches([' ', '\t']);
    }
    Some(cmd)
}

/// A literal staging request is useful context for the reviewer. It still
/// requires a decision on the entire native command, including Git's hooks
/// and filters. Never infer a grant from this syntactic hint.
fn staging_scope(command: &str, cwd: &Path, root: Option<&Path>) -> Option<&'static str> {
    let cmd = at_root(command, cwd, root)?;
    static STAGE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r"^git[ \t]+add[ \t]+(?P<targets>-A|--all|\.|(?:--[ \t]+)?[\pL\pN_+][\pL\pN._/+-]*(?:[ \t]+[\pL\pN_+][\pL\pN._/+-]*)*)",
            r"(?:[ \t]+2>&1)?(?:[ \t]*\|[ \t]*head[ \t]+-(?:n[ \t]+)?[1-9][0-9]{0,3})?",
            r#"(?:[ \t]*;[ \t]*echo[ \t]+"(?:EXIT=)?\$\?")?$"#
        )).unwrap()
    });
    let capture = STAGE.captures(cmd)?;
    let targets = capture.name("targets")?.as_str();
    let scope = match targets {
        "-A" | "--all" => "all",
        "." => "currentDirectory",
        _ if !needs_person(targets, cwd, true)
            && targets
                .split_ascii_whitespace()
                .all(|p| p == "--" || super::reviewable_path(cwd, &json!(p), false)) =>
        {
            "paths"
        }
        _ => return None,
    };
    let git = cwd.join(".git");
    (git.is_dir() && !git.is_symlink()).then_some(scope)
}

pub(super) fn read_proposal(args: &Value) -> Option<Value> {
    let path = Path::new(args["file_path"].as_str()?);
    let parent = path.parent()?.canonicalize().ok()?;
    let resolved = parent.join(path.file_name()?);
    if !path.is_absolute()
        || !parent.is_dir()
        || path.is_symlink()
        || sandbox::sensitive_path(path)
        || sandbox::sensitive_path(&resolved)
        || resolved
            .components()
            .any(|c| c.as_os_str().to_string_lossy().starts_with('.'))
        || path.to_string_lossy().chars().any(char::is_control)
    {
        return None;
    }
    if !resolved.is_file() {
        return None;
    }
    Some(json!({"file_path":path,"resolvedPath":resolved,"operation":"read"}))
}

pub(super) async fn authorize(
    hub: &Hub,
    stream: &str,
    args: &Value,
    root: Option<&Path>,
    abort: Option<&CancellationToken>,
    scope: &mut ExecutionScope,
    forced: bool,
) -> Option<bool> {
    const TOOL: &str = "run_shell_command";
    let command = args["command"].as_str()?;
    let cwd = scope.local_cwd.as_deref()?;
    if !args.as_object()?.keys().all(|key| {
        matches!(
            key.as_str(),
            "command"
                | "cwd"
                | "timeout"
                | "timeout_seconds"
                | "project_id"
                | "project"
                | "run_as_admin"
                | "local_access"
        )
    }) || !matches!(args.get("local_access"), None | Some(Value::Bool(_)))
    {
        return Some(false);
    }
    let local = args["local_access"] == true || root.is_none_or(|r| !cwd.starts_with(r));
    if !local
        && root.is_some_and(|r| {
            sandbox::reviewable_inspection(command, cwd, r)
                || sandbox::review_only_query(command, cwd, r)
                || isolated_verification(command)
        })
    {
        return None;
    }
    let target = if local {
        Environment::Local
    } else {
        environment(command)
    };
    if target == Environment::Inspection {
        // Keep existing fixed reads, isolated pipelines and metadata snapshots.
        return None;
    }
    let native = target == Environment::Local;
    let skill = mcp_skill::guard(hub, stream, None, TOOL, args, root, true);
    let manual = forced
        || (skill.is_some() && native)
        || needs_person(at_root(command, cwd, root).unwrap_or(command), cwd, native)
        || launches_local_worker(TOOL, args)
        || args.to_string().len() > MAX_REVIEW_BYTES;
    let review = (!manual).then(|| {
        let mut proposal = args.clone();
        proposal["workspace_root"] = json!(root);
        proposal["resolvedCwd"] = json!(cwd);
        proposal["executionAccess"] = json!(if native { "local" } else { "workspace" });
        if skill.is_some() {
            // Untrusted origin is evidence, never authority. Do not transfer
            // the remote text, server address or resource URI.
            proposal["remoteSkillContext"] = json!(true);
        }
        if let Some(targets) = staging_scope(command, cwd, root) {
            proposal["gitStageScope"] = json!(targets);
        }
        proposal
    });
    let effect = if native {
        "本次命令将以当前用户身份运行，可访问项目外文件、本机登录环境和网络"
    } else {
        "本次命令可修改工作区文件"
    };
    let origin = match skill {
        Some(AskPolicy::McpSkill(origin)) => format!("MCP Skill · {origin}\n"),
        _ => String::new(),
    };
    let summary = format!(
        "{origin}{effect}\ncwd={}\ncommand={}",
        json!(cwd),
        json!(command)
    );
    let approved = ask_host(
        hub,
        stream,
        TOOL,
        args,
        abort,
        AskPolicy::LocalCommand {
            summary,
            review,
            native,
        },
        Some(scope),
    )
    .await;
    Some(approved)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ordinary_external_files_can_be_reviewed_without_sending_contents() {
        let tmp = tempfile::Builder::new()
            .prefix("wb-local-file")
            .tempdir()
            .unwrap();
        let path = tmp.path().join("report.txt");
        let args = json!({"file_path":path});
        assert!(read_proposal(&args).is_none());
        std::fs::write(&path, "body-only-fixture").unwrap();
        assert!(!read_proposal(&args)
            .unwrap()
            .to_string()
            .contains("body-only-fixture"));
        assert!(read_proposal(&json!({"file_path":tmp.path().join(".env")})).is_none());
    }

    #[cfg(unix)]
    #[test]
    fn stage_hint_covers_literal_output_formatting_only() {
        let tmp = tempfile::Builder::new()
            .prefix("wb-token")
            .tempdir()
            .unwrap();
        let root = tmp.path().canonicalize().unwrap();
        std::fs::create_dir(root.join(".git")).unwrap();
        let stage = |s| staging_scope(s, &root, Some(&root));
        let command = format!(
            r#"cd {} && git add -A 2>&1 | head -20; echo "EXIT=$?""#,
            root.display()
        );
        assert_eq!(stage(&command), Some("all"));
        assert_eq!(stage("git add -- docs/report.md"), Some("paths"));
        assert_eq!(stage("git add ."), Some("currentDirectory"));
        for other in [
            "cd .. && git add -A",
            "git add -A; git push",
            "git add -A | head -1 > out",
            "git add -f .env",
            "git add -- docs/../../outside",
            "git add token",
            "git add -- $(date)",
            "git add .; echo $(rm old)",
            "git add -A\nwhoami",
        ] {
            assert_eq!(stage(other), None, "{other}");
        }
    }

    #[test]
    fn choose_effect_not_a_command_allowlist() {
        assert_eq!(
            environment("git status --short && git log -1"),
            Environment::Inspection
        );
        assert_eq!(
            environment("git -C . add -- docs/a.md && git commit -m 'test'"),
            Environment::Local
        );
        assert_eq!(environment("git push origin HEAD"), Environment::Local);
        assert_eq!(environment("command git add a"), Environment::Local);
        assert_eq!(
            environment("GIT_EDITOR=true git commit -m 'test'"),
            Environment::Local
        );
        assert_eq!(
            environment("env LANG=C git push origin dev"),
            Environment::Local
        );
        assert_eq!(
            environment("echo hello > result.txt"),
            Environment::Workspace
        );
        assert_eq!(
            environment("./brand-new-builder --write"),
            Environment::Workspace
        );
        assert_eq!(environment("node script.js"), Environment::Workspace);
    }

    #[test]
    fn destructive_or_sensitive_proposals_need_a_person() {
        for command in [
            "git push --force-with-lease",
            "git reset --hard",
            "cat .env",
            "echo $API_KEY",
            "rm file",
        ] {
            assert!(
                needs_person(command, Path::new("/work"), false),
                "{command}"
            );
        }
        assert!(!needs_person(
            "git push origin main",
            Path::new("/work"),
            true
        ));
        assert!(needs_person(
            "git push -f origin main",
            Path::new("/work"),
            true
        ));
        assert!(!needs_person(
            "env CI=1 test-runner -f tests.toml",
            Path::new("/work"),
            false
        ));
    }

    #[cfg(unix)]
    #[test]
    fn workspace_name_is_excluded_only_for_literal_redundant_cd() {
        let root = Path::new("/work/project-token");
        let gate = |s| needs_person(at_root(s, root, Some(root)).unwrap_or(s), root, false);
        assert!(!gate("cd '/work/project-token' && python3 tests.py"));
        assert!(gate("cd /work/project-token && cat .env"));
        assert!(gate("cd /other/project-token && python3 tests.py"));
        assert!(gate("cd /work/project-token; cat private-token"));
        assert!(gate("cd /work/project-token && echo $API_KEY"));
    }
}
