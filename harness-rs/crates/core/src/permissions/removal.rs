//! Only one existing, ordinary workspace file or one empty directory can
//! reach review here. This is a POSIX grammar, not a parser for cmd.exe.
use serde_json::Value;
use std::path::Path;

#[cfg(not(unix))]
pub(super) fn proposal(_: &Value, _: &Path, _: &Path) -> Option<Value> {
    None
}

#[cfg(not(unix))]
pub(super) fn pinned_command(_: &Value) -> Option<String> {
    None
}

#[cfg(unix)]
fn operand(command: &str) -> Option<(bool, &str)> {
    // Accept quotes only around the entire operand. In particular, the
    // spelling inspected by the sensitive-name filter must stay literal.
    let command = command.trim_matches([' ', '\t']);
    let (program, tail) = command.split_once([' ', '\t'])?;
    let directory = match program {
        "rm" | "/bin/rm" | "/usr/bin/rm" => false,
        "rmdir" | "/bin/rmdir" | "/usr/bin/rmdir" => true,
        _ => return None,
    };
    let mut tail = tail.trim_start_matches([' ', '\t']);
    if !directory {
        if let Some(("-f", rest)) = tail.split_once([' ', '\t']) {
            tail = rest.trim_start_matches([' ', '\t']);
        }
    }
    if let Some(("--", rest)) = tail.split_once([' ', '\t']) {
        tail = rest.trim_start_matches([' ', '\t']);
    }
    let path = match tail.chars().next()? {
        quote @ ('\'' | '"') => tail.strip_prefix(quote)?.strip_suffix(quote)?,
        _ if !tail.contains(' ') => tail,
        _ => return None,
    };
    let path = path.strip_prefix("./").unwrap_or(path);
    if path.starts_with('-')
        || !path
            .chars()
            .all(|c| c.is_alphanumeric() || " _-./+".contains(c))
        || path
            .split('/')
            .any(|p| p.is_empty() || p.starts_with('.') || p.trim() != p)
    {
        return None;
    }
    Some((directory, path))
}

#[cfg(unix)]
pub(super) fn proposal(args: &Value, root: &Path, cwd: &Path) -> Option<Value> {
    use serde_json::json;
    use std::os::unix::fs::MetadataExt;
    use worldbase_exec::sandbox;

    let command = args["command"].as_str()?;
    let (directory, operand) = operand(command)?;
    if root.to_str()?.chars().any(char::is_control)
        || sandbox::validate_root(root).ok()? != root
        || root
            .components()
            .any(|c| c.as_os_str().eq_ignore_ascii_case(".git"))
        || !cwd.starts_with(root)
        || cwd.canonicalize().ok()? != cwd
        || args
            .get("cwd")
            .is_some_and(|v| v.as_str().is_none_or(|s| root.join(s) != cwd))
        || !super::reviewable_in_folders("run_shell_command", args, root, None, Some(cwd))
    {
        return None;
    }
    let target = cwd.join(operand);
    let relative = target.strip_prefix(root).ok()?.to_str()?;
    // Check every component, including any intermediate cwd directories.
    if !super::reviewable_path(root, &json!(relative), false)
        || target.canonicalize().ok()? != target
    {
        return None;
    }
    let meta = target.symlink_metadata().ok()?;
    if meta.dev() != root.metadata().ok()?.dev() || meta.permissions().readonly() {
        return None;
    }
    if directory {
        if !meta.is_dir() || target.read_dir().ok()?.next().is_some() {
            return None;
        }
    } else if !meta.is_file() || meta.nlink() != 1 {
        return None;
    }
    // Recompute this evidence after review. Neither contents nor directory
    // entries are sent to the reviewer, including on a failed check.
    let mut evidence = json!({
        "command": command, "workspace_root":root, "resolvedCwd": cwd,
        "executionAccess":"workspace", "resolvedPath":target,
        "operation":if directory { "removeEmptyDirectory" } else { "deleteFile" },
        "size":meta.len(), "device":meta.dev(), "inode":meta.ino(),
        "modified":[meta.mtime(),meta.mtime_nsec()],
        "changed":[meta.ctime(),meta.ctime_nsec()],
    });
    if !directory {
        evidence["fingerprint"] = json!(super::files::deletion_stamp(root, Path::new(relative))?);
    }
    pinned_command(&evidence)?;
    Some(evidence)
}

/// The workspace shell prepends node_modules/.bin to PATH. Never resolve a
/// reviewed removal through it. Reparse the literal operand, avoid recursive
/// flags, and report a missing file even if the original command used -f.
#[cfg(unix)]
pub(super) fn pinned_command(evidence: &Value) -> Option<String> {
    let (directory, path) = operand(evidence["command"].as_str()?)?;
    let cwd = Path::new(evidence["resolvedCwd"].as_str()?);
    let root = Path::new(evidence["workspace_root"].as_str()?);
    if !cwd.starts_with(root) || cwd.join(path) != Path::new(evidence["resolvedPath"].as_str()?) {
        return None;
    }
    let program = if directory { "rmdir" } else { "rm" };
    let binary = ["/bin", "/usr/bin"]
        .into_iter()
        .map(|dir| Path::new(dir).join(program))
        .find(|p| p.is_file() && p.canonicalize().is_ok_and(|p| !p.starts_with(root)))?;
    // The operand grammar excludes single quotes, operators and expansions.
    Some(format!("{} './{path}'", binary.display()))
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use serde_json::json;
    use std::{fs, os::unix::fs::symlink};

    #[test]
    fn single_literal_file_and_empty_directory_use_system_binaries() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let dir = root.join("reports");
        fs::create_dir(&dir).unwrap();
        fs::create_dir(dir.join("empty")).unwrap();
        fs::write(dir.join("old.txt"), "file-body-never-disclosed").unwrap();
        fs::write(dir.join("旧 报告.md"), "file-body-never-disclosed").unwrap();
        fs::create_dir_all(dir.join("node_modules/.bin")).unwrap();
        fs::write(dir.join("node_modules/.bin/rm"), "untrusted").unwrap();
        for (command, expected) in [
            ("rm old.txt", "/rm './old.txt'"),
            ("rm -f -- ./old.txt", "/rm './old.txt'"),
            ("/bin/rm '旧 报告.md'", "/rm './旧 报告.md'"),
            ("rm -f \"旧 报告.md\"", "/rm './旧 报告.md'"),
            ("rmdir -- empty", "/rmdir './empty'"),
        ] {
            let input = json!({"command":command,"cwd":"reports"});
            let evidence = proposal(&input, &root, &dir).unwrap();
            assert_eq!(evidence["executionAccess"], "workspace");
            assert!(!evidence.to_string().contains("file-body-never-disclosed"));
            let pinned = pinned_command(&evidence).unwrap();
            assert!(pinned == format!("/bin{expected}") || pinned == format!("/usr/bin{expected}"));
        }
    }

    #[test]
    fn unsafe_syntax_targets_and_grant_combinations_stay_out_of_review() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        for name in [
            "old",
            "other",
            ".env",
            "private.key",
            "passwords.txt",
            ".git/config",
            "dir/file",
        ] {
            let file = root.join(name);
            fs::create_dir_all(file.parent().unwrap()).unwrap();
            fs::write(file, "fixture").unwrap();
        }
        fs::create_dir(root.join("empty")).unwrap();
        fs::write(root.join("sensitive.txt"), "password=sample").unwrap();
        fs::write(root.join("large.txt"), vec![b'x'; 65537]).unwrap();
        for command in [
            "rm sensitive.txt",
            "rm large.txt",
            "rm -rf old",
            "rm -rf dir",
            "rm empty",
            "rm -f missing",
            "rmdir dir",
            "rmdir -p empty",
            "rmdir old",
            "rmdir .",
            "rm /old",
            "rm ../old",
            "rm dir/../old",
            "rm .git/config",
            "rm .env",
            "rm private.key",
            "rm passwords.txt",
            "rm old other",
            "rm old && rm other",
            "rm old; true",
            "rm old\nwhoami",
            "rm old > other",
            "rm old | cat",
            "rm *",
            "rm 'o*'",
            "rm {old,other}",
            "rm $NAME",
            "rm $(echo old)",
            "rm `echo old`",
            "rm ''old",
            "rm 'old",
            "./rm old",
            "command rm old",
            "sudo rm old",
            "rm -- -f old",
        ] {
            assert!(
                proposal(&json!({"command":command}), &root, &root).is_none(),
                "{command}"
            );
        }
        for (key, value) in [
            ("local_access", json!(true)),
            ("run_as_admin", json!(true)),
            ("dependency_paths", json!(["/tmp"])),
            ("cwd", json!("dir")),
            ("executionAccess", json!("workspace")),
        ] {
            let mut args = json!({"command":"rm old"});
            args[key] = value;
            assert!(proposal(&args, &root, &root).is_none(), "{key}");
        }
    }

    #[test]
    fn changed_identity_links_and_nonempty_directory_invalidate_evidence() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let path = root.join("item");
        let input = json!({"command":"rm item"});
        let inspect = || proposal(&input, &root, &root);
        fs::write(&path, "old").unwrap();
        let first = inspect().unwrap();
        assert_eq!(first, inspect().unwrap());
        fs::rename(&path, root.join("original")).unwrap();
        fs::write(&path, "new").unwrap();
        assert_ne!(first, inspect().unwrap());
        fs::hard_link(&path, root.join("second")).unwrap();
        assert!(inspect().is_none());
        symlink(root.join("original"), root.join("link")).unwrap();
        assert!(proposal(&json!({"command":"rm link"}), &root, &root).is_none());
        let dir = root.join("dir");
        fs::create_dir(&dir).unwrap();
        let empty = json!({"command":"rmdir dir"});
        assert!(proposal(&empty, &root, &root).is_some());
        fs::write(dir.join("nested"), "keep").unwrap();
        assert!(proposal(&empty, &root, &root).is_none());
        symlink(&dir, root.join("alias")).unwrap();
        assert!(proposal(&json!({"command":"rm alias/nested"}), &root, &root).is_none());
        assert!(proposal(&json!({"command":"rm nested","cwd":"alias"}), &root, &dir).is_none());
    }
}
