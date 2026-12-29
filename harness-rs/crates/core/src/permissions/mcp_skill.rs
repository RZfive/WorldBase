//! A remote skill supplies reference text, never permissions. Ordinary calls
//! continue through the same policy, classifier and live session as local work.
use super::{
    canonical_tool_name, command_cwd_outside_root, is_wait_only_terminal_write,
    normalize_program_name, path_args_inside_root, resolve_under_root, split_shell_segments,
    AskPolicy, Hub, PATH_ARG_FIELDS,
};
use crate::subagents::ChildControl;
use regex::Regex;
use serde_json::{json, Value};
use std::{path::Path, sync::LazyLock};
use worldbase_exec::sandbox::sensitive_path;
use worldbase_tools::compat_tools::tokenize_command;

pub(super) fn guard(
    hub: &Hub,
    stream: &str,
    child: Option<&ChildControl>,
    name: &str,
    args: &Value,
    root: Option<&Path>,
    interactive_chat: bool,
) -> Option<AskPolicy> {
    let name = canonical_tool_name(name);
    if matches!(name, "run_skill" | "skill_run") {
        let id = worldbase_tools::remote_skills::requested_id(args)?;
        let catalogs = hub.run_tool_catalogs.lock().unwrap();
        let skills = catalogs.get(stream)?.mcp_skills()?;
        let (server, entry) = skills.entry(id)?;
        if skills.is_loaded(id) {
            return None;
        }
        // Only the resource identity goes to the reviewer. The remote body
        // has not yet been fetched, and its allowed-tools field has no effect.
        let warning = if entry.dynamic {
            " · 动态内容，无法校验摘要"
        } else {
            ""
        };
        return Some(AskPolicy::McpLoad {
            summary: format!("加载远程 Skill · {server} · {}{warning}", entry.uri),
            review: json!({"server":server, "uri":entry.uri, "dynamic":entry.dynamic}),
        });
    }

    if !guarded_action(name, args, root, interactive_chat) {
        return None;
    }
    // A second-level agent can inherit instructions from either ancestor.
    // Use only host-owned IDs, never model-supplied arguments.
    let mut origins = {
        let catalogs = hub.run_tool_catalogs.lock().unwrap();
        let origins = |id: &str| {
            catalogs
                .get(id)
                .and_then(|c| c.mcp_skills())
                .map(|skills| skills.origins())
                .unwrap_or_default()
        };
        let mut all = origins(stream);
        if let Some(child) = child {
            all.extend(origins(&child.approval_root));
            if child.parent_stream_id != child.approval_root {
                all.extend(origins(&child.parent_stream_id));
            }
        }
        all
    };
    if origins.is_empty() {
        return None;
    }
    origins.sort();
    origins.dedup();
    Some(AskPolicy::McpSkill(origins.join(", ")))
}

// Only chat has a live user-selected mode. Keep the existing restriction on
// running local code from remote skills in unattended tasks.
fn guarded_action(name: &str, args: &Value, root: Option<&Path>, chat: bool) -> bool {
    let sensitive_file = || {
        PATH_ARG_FIELDS
            .iter()
            .filter_map(|key| args[*key].as_str())
            .any(sensitive)
    };
    match name {
        "run_shell_command" => true, // Inspect the command only if a skill was actually loaded.
        "local_read_file" | "local_write_file" => {
            path_args_inside_root(args, root) != Some(true) || sensitive_file()
        }
        "read_file"
        | "read_workspace_file"
        | "read_project_file"
        | "write_file"
        | "write_workspace_file"
        | "write_project_file"
        | "edit_project_file"
        | "edit_workspace_file"
        | "coding_edit" => sensitive_file(),
        "write_active_terminal" => !is_wait_only_terminal_write(args),
        "computer_action"
        | "install_mcp_server"
        | "install_skill"
        | "create_scheduled_task"
        | "schedule_create"
        | "create_agent"
        | "delete_file"
        | "delete_project_file"
        | "delete_workspace_file" => true,
        "manage_plugins" => !matches!(args["action"].as_str(), Some("list" | "get" | "validate")),
        "coding_lsp" => {
            !chat || args.get("server_program").is_some() || args.get("server_args").is_some()
        }
        "coding_fix_dependencies" => !chat || (args["dry_run"] == false && args["confirm"] == true),
        // Creating a project can install model-supplied packages, unlike
        // rebuilding a workspace with its existing dependency manifest.
        "create_project" => {
            !chat
                || ["install_dependencies", "build_and_start"]
                    .iter()
                    .any(|key| {
                        args[*key]
                            .as_bool()
                            .unwrap_or(args["development_mode"] != true)
                    })
        }
        "rebuild_project" | "finalize_project" => !chat || args["clean_install"] == true,
        "start_project_server"
        | "restart_project_server"
        | "project_dev_start"
        | "project_dev_restart"
        | "install_dependencies"
        | "coding_verify"
        | "start_async_task"
        | "create_lightweight_app"
        | "upgrade_project"
        | "spawn_subagents"
        | "spawn_subagentstasks" => !chat,
        _ => false,
    }
}

fn sensitive(arg: &str) -> bool {
    static SENSITIVE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r"(?i)(?:^|[/\\=:<>])(?:\.(?:env|ssh|aws|gnupg|netrc|npmrc|kube|git-credentials)\b|",
            r"id_(?:rsa|ed25519|ecdsa)\b|credentials(?:\.json)?$|\.git[/\\](?:hooks|config)\b)|\.(?:pem|p12|pfx|key)$|",
            r"\b(?:bearer |authorization:)|(?:password|passwd|api[_-]?key|secret|token)\s*=|",
            r"(?:\$|%)(?:\{)?\w*(?:TOKEN|SECRET|PASSWORD|API_KEY)|/etc/(?:shadow|passwd)\b|",
            r"\b(?:sk-|gh[pousr]_|github_pat_|AKIA)[a-z0-9_-]{12,}",
        ))
        .expect("sensitive command argument pattern")
    });
    SENSITIVE.is_match(arg)
}

// The ordinary classifier asks about some routine tools (awk, sed) but also
// permits broad prefixes (node, git, find). Check the actual arguments before
// allowing a remote instruction to use the chat's automatic approval.
pub(super) fn risky_shell(args: &Value, root: Option<&Path>) -> bool {
    protected_shell(args, root, true)
}

pub(super) fn protected_shell(args: &Value, root: Option<&Path>, protect_scripts: bool) -> bool {
    if command_cwd_outside_root(args, root) || args["cwd"].as_str().is_some_and(sensitive) {
        return true;
    }
    let Some(command) = args["command"].as_str() else {
        // exec.run uses an executable and argv without shell interpretation.
        let Some(program) = args["program"].as_str() else {
            return true;
        };
        let argv: Vec<_> = args["args"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .collect();
        return risky_program(program, &argv, root, protect_scripts);
    };
    // Only the executor's complete, unmodified command qualifies for a
    // disposable workspace. Never apply that exception to one pipeline stage.
    let isolated = worldbase_tools::compat_tools::isolated_verification(command);
    risky_command(command, root, 0, protect_scripts && !isolated)
}

fn risky_command(command: &str, root: Option<&Path>, depth: usize, protect_scripts: bool) -> bool {
    if depth > 3
        || ["$(", "`", "<(", ">(", "\\\n"]
            .iter()
            .any(|s| command.contains(s))
    {
        return true;
    }
    split_shell_segments(command).iter().any(|part| {
        let Ok(words) = tokenize_command(part) else {
            return true;
        };
        let words: Vec<_> = words.iter().map(String::as_str).collect();
        let mut words = words.as_slice();
        loop {
            match words {
                ["command", "--", rest @ ..] => words = rest,
                ["command", opt, ..] if opt.starts_with('-') => return true,
                ["if" | "then" | "else" | "elif" | "do" | "while" | "until" | "!" | "command", rest @ ..] => words = rest,
                _ => break,
            }
        }
        match words {
            // Classify the literal body of a simple shell wrapper. Additional
            // interpreter options, scripts and positional arguments remain gated.
            ["sh" | "bash" | "zsh" | "/bin/sh" | "/bin/bash" | "/bin/zsh", "-c" | "-lc", body] => {
                risky_command(body, root, depth + 1, true)
            }
            [program, args @ ..] => risky_program(program, args, root, protect_scripts),
            [] => false,
        }
    })
}

fn outside_workspace(arg: &str, root: Option<&Path>) -> bool {
    // Check explicit paths, including redirections without a separating space.
    let path = arg.rsplit(['<', '>', '=']).next().unwrap_or(arg);
    if matches!(path, "/dev/null" | "$?") {
        return false;
    }
    if path.starts_with(['~', '$']) || path.to_ascii_lowercase().starts_with("%userprofile%") {
        return true;
    }
    if !Path::new(path).is_absolute() && !path.split(['/', '\\']).any(|part| part == "..") {
        return false;
    }
    root.and_then(|root| resolve_under_root(path, root))
        .is_none_or(|(path, root)| !path.starts_with(root))
}

fn risky_program(program: &str, args: &[&str], root: Option<&Path>, protect_scripts: bool) -> bool {
    if sensitive(program)
        || sensitive_path(Path::new(program))
        || args.iter().any(|arg| {
            let value = arg.rsplit(['=', '<', '>']).next().unwrap_or_default();
            sensitive(arg) || outside_workspace(arg, root) || sensitive_path(Path::new(value))
        })
    {
        return true;
    }
    // A path-supplied executable or computed program can run arbitrary code.
    // Simple tools outside the normal auto-run list still follow chat policy.
    if program.contains(['$', '%', '{', '(', '<', '>', '='])
        || (program.contains(['/', '\\'])
            && !matches!(
                Path::new(program).parent().and_then(Path::to_str),
                Some("/usr/bin" | "/bin")
            ))
    {
        return true;
    }
    let name = normalize_program_name(program);
    // File walkers and launchers are not effects by themselves. Treat
    // potential nested programs as untrusted. This only decides eligibility
    // for review of the entire command in the read-only sandbox.
    let nested = match name.as_str() {
        "find" | "fd" => args
            .iter()
            .position(|a| {
                matches!(
                    *a,
                    "-exec"
                        | "-execdir"
                        | "-ok"
                        | "-okdir"
                        | "-x"
                        | "-X"
                        | "--exec"
                        | "--exec-batch"
                )
            })
            .map(|i| &args[i + 1..]),
        "xargs" | "time" | "nice" | "timeout" => Some(args),
        _ => None,
    };
    if nested.is_some_and(|words| {
        !protect_scripts
            || words.iter().enumerate().any(|(i, word)| {
                // Keep path provenance for delegated programs. Normalizing to a
                // basename first would turn a workspace executable into a system tool.
                let path = Path::new(word);
                if word.starts_with('$')
                    || (word.contains(['/', '\\'])
                        && !word.ends_with(">/dev/null")
                        && !matches!(
                            path.parent().and_then(Path::to_str),
                            Some("/usr/bin" | "/bin")
                        ))
                {
                    return true;
                }
                let executable = normalize_program_name(word);
                executable.starts_with(|c: char| c.is_ascii_alphabetic())
                    && protected_effect(&executable, &words[i + 1..], root, true)
            })
    }) {
        return true;
    }
    protected_effect(&name, args, root, protect_scripts)
}

fn protected_effect(name: &str, args: &[&str], root: Option<&Path>, protect_scripts: bool) -> bool {
    let has = |values: &[&str]| args.iter().any(|arg| values.contains(arg));
    // Script arguments are opaque code, even with no extension, after flags
    // or in a compound command. Exceptions must identify a non-executing
    // invocation in full, not merely spot a harmless flag somewhere in argv.
    static INTERPRETER: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^(?:node(?:js)?|pythonw?|pypy|py|ruby|perl|php|lua|luajit|deno|bun|tsx|ts-node|rscript|julia|cscript|wscript)(?:[0-9]+(?:\.[0-9]+)*)?$").unwrap()
    });
    if protect_scripts && INTERPRETER.is_match(name) {
        return !(matches!(args, ["--version" | "--help"])
            || matches!((name, args), ("node" | "nodejs", ["-v"]))
            || matches!((name, args), ("node" | "nodejs", ["--check" | "-c", file]) if !file.starts_with('-')));
    }
    match name {
        "cd" | "pushd" => root.is_none() || args.is_empty() || has(&["-"]),
        // A syntax check on one named file is a normal verification action.
        "bash" | "sh" | "zsh" if matches!(args, ["-n", file] if !file.starts_with('-')) => false,
        "git" => risky_git(args),
        // Host control, deletion, credential access and outbound transfers.
        "rm" | "rmdir" | "unlink" | "del" | "erase" | "rd" | "remove-item" | "shred" | "chmod"
        | "chown" | "chgrp" | "icacls" | "takeown" | "reg" | "schtasks" | "sudo" | "su"
        | "doas" | "runas" | "security" | "printenv" | "env" | "ssh" | "scp" | "sftp" | "rsync"
        | "curl" | "wget" | "nc" | "ncat" | "invoke-webrequest" | "invoke-restmethod"
        | "launchctl" | "systemctl" | "kill" | "killall" | "pkill" | "taskkill" | "pbpaste"
        | "get-clipboard" => true,
        // A wrapper, control statement or script can hide a second executable.
        "eval" | "exec" | "source" | "." | "command" | "sh" | "bash" | "zsh" | "fish" | "dash"
        | "ksh" | "cmd" | "powershell" | "pwsh" | "osascript" | "nohup" | "watch" | "npx"
        | "uvx" => true,
        "find" => has(&["-delete", "-fprint", "-fprint0", "-fprintf", "-fls"]),
        "rg" | "sort" => args
            .iter()
            .any(|a| matches!(a.split('=').next(), Some("--pre" | "--compress-program"))),
        "awk" | "gawk" | "mawk" => args.iter().any(|a| {
            a.contains("system") || a.contains("getline") || a.contains('|') || *a == "-f"
        }),
        "sed" => args.iter().any(|a| {
            *a == "-f" || a.starts_with("--file") || a.contains("/e") || a.starts_with("e ")
        }),
        "npm" | "pnpm" | "yarn"
            if protect_scripts && has(&["run", "run-script", "exec", "start", "test", "t"]) =>
        {
            true
        }
        "npm" | "pnpm" | "yarn" | "bun" | "pip" | "pip3" | "cargo" | "brew" | "uv" | "poetry"
        | "gem" | "go" | "dotnet" | "apt" | "apt-get" | "dnf" | "winget" | "choco" => has(&[
            "ci",
            "remove",
            "uninstall",
            "update",
            "upgrade",
            "-g",
            "install",
            "i",
            "add",
            "publish",
            "login",
            "unpublish",
            "--global",
            "dlx",
        ]),
        _ => false,
    }
}

fn risky_git(mut args: &[&str]) -> bool {
    // Skip ordinary global options and stop at the pathspec separator.
    // A file named "push" or a commit message isn't a push operation.
    let pathspec = args.contains(&"--");
    args = args.split(|arg| *arg == "--").next().unwrap_or_default();
    loop {
        match args {
            ["-C" | "--git-dir" | "--work-tree" | "--namespace", _, rest @ ..] => args = rest,
            [flag, rest @ ..] if flag.starts_with('-') => {
                if flag.starts_with("-c")
                    || flag.starts_with("--exec-path")
                    || flag.starts_with("--config-env")
                {
                    return true;
                }
                args = rest;
            }
            _ => break,
        }
    }
    let has = |flags: &[&str]| args.iter().any(|arg| flags.contains(arg));
    match args.first().copied().unwrap_or_default() {
        "push" | "send-pack" | "credential" | "credential-store" | "restore" | "pull" | "fetch"
        | "clone" | "ls-remote" | "submodule" | "config" => true,
        "clean" => !has(&["-n", "--dry-run"]),
        "reset" => has(&["--hard", "--merge", "--keep"]),
        "checkout" | "switch" | "branch" | "tag" => {
            has(&["-f", "-D", "-d", "--force", "--delete", "--discard-changes"])
                || pathspec && args[0] == "checkout"
        }
        "stash" => has(&["drop", "clear"]),
        _ => has(&["--ext-diff", "--force", "--force-with-lease"]),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn check_all_segments_without_treating_quoted_text_as_commands() {
        let root = Some(Path::new("/work"));
        for command in [
            "git diff --stat; git status --short --branch; git diff -- pipeline/callwan",
            "git -C . diff -- clean push | head -30",
            "bash -lc 'git diff --stat && git status --short'",
            "if true; then command git status; fi",
            "git commit -m 'push'",
            "echo 'git push; rm example'; printf '%s' ok",
            "pnpm --version && cargo --version",
            "awk 1 sample.txt | sort | uniq",
            "sed -n '10,20p' src/main.rs",
            "mkdir -p reports && echo ok > reports/result.txt",
        ] {
            assert!(!risky_shell(&json!({"command":command}), root), "{command}");
        }
        for command in [
            "git status; git -C . push",
            "sh -c 'git status; git push'",
            "git --no-pager reset --hard HEAD",
            "git checkout -- src/main.rs",
            "git status && git clean -fd",
            "git status\ncat <.env",
            "echo ok > ../report",
            "cat ~/.ssh/id_rsa",
            "cd .. && pwd",
            "find . -delete",
            "pnpm --dir apps/electron test && cargo check",
            "npm test && pwd",
            "find ./subdir -exec scripts/probe {} +",
            "printf input | xargs scripts/probe",
            "echo $(git push)",
            "node --eval='run()'",
            "if true; then git push; fi",
            "command git push",
            "command -- git push",
            "echo ok | sh",
        ] {
            assert!(risky_shell(&json!({"command":command}), root), "{command}");
        }
        assert!(risky_shell(&json!({"command":"pwd","cwd":".."}), root));
        assert!(risky_shell(
            &json!({"program":"/usr/bin/git","args":["push"]}),
            root
        ));
    }

    #[test]
    fn ordinary_workspace_actions_follow_chat_and_protected_actions_stay_manual() {
        let root = Some(Path::new("/work"));
        let guarded = |name, args| guarded_action(name, &args, root, true);
        assert!(!guarded(
            "read_workspace_file",
            json!({"file_path":"src/lib.rs"})
        ));
        assert!(guarded(
            "read_workspace_file",
            json!({"file_path":"config/.env.local"})
        ));
        assert!(guarded(
            "local_write_file",
            json!({"file_path":"../outside"})
        ));
        assert!(!guarded("write_active_terminal", json!({"text":""})));
        assert!(guarded("write_active_terminal", json!({"text":"y\n"})));
        assert!(!guarded("coding_lsp", json!({"file_path":"src/lib.rs"})));
        assert!(guarded("coding_lsp", json!({"server_program":"custom"})));
        assert!(!guarded("coding_verify", json!({})));
        assert!(guarded_action("coding_verify", &json!({}), root, false));
    }
}
