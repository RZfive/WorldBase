use super::*;
use std::fs;

#[cfg(target_os = "macos")]
#[test]
fn electron_node_reads_only_its_runtime_and_no_linked_framework_root() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let root = temp.path().canonicalize()?;
    let contents = root.join("Desktop.app/Contents");
    let binary = contents.join("MacOS/Desktop");
    let info = contents.join("Info.plist");
    let frameworks = contents.join("Frameworks");
    fs::create_dir_all(binary.parent().unwrap())?;
    fs::create_dir(&frameworks)?;
    fs::write(&info, "")?;
    let mut read = Vec::new();
    mac::electron_runtime(&binary, &mut read);
    assert_eq!(read, [frameworks.clone(), info.clone()]);
    fs::rename(&frameworks, root.join("outside"))?;
    std::os::unix::fs::symlink(root.join("outside"), &frameworks)?;
    read.clear();
    mac::electron_runtime(&binary, &mut read);
    assert_eq!(read, [info]);
    read.clear();
    mac::electron_runtime(&root.join("node/bin/node"), &mut read);
    assert!(read.is_empty());
    Ok(())
}

#[tokio::test]
async fn downloads_flow_only_to_same_turn_project_verification() -> Result<()> {
    let root = tempfile::tempdir()?;
    let repo = root.path().join("repo");
    let copy = root.path().join("copy");
    let other = root.path().join("other");
    let archive = Path::new("cargo/registry/cache");
    let turn = BuildCache::default();
    let guard = turn
        .scope(async {
            cache::register_copy(repo.clone(), copy.clone());
            // Verify once before fetching. A later fetch must become visible to
            // the already existing isolated cache without sharing its writes.
            let verify = cache::acquire(&copy, Profile::Workspace)?;
            let live = cache::acquire(&repo, Profile::Dependencies(Registry::Cargo))?;
            assert_ne!(verify.path, live.path);
            assert_eq!(cache::acquire(&repo, Profile::Workspace)?.path, live.path);
            fs::create_dir_all(live.path.join(archive))?;
            assert!(verify.staged(Registry::Cargo, archive).is_none());
            live.writable_stores(Profile::Dependencies(Registry::Cargo))?;
            assert_eq!(
                verify.staged(Registry::Cargo, archive),
                Some(live.path.join(archive))
            );
            assert!(verify.staged(Registry::Npm, archive).is_none());
            assert!(verify.staged(Registry::Cargo, Path::new("")).is_none());
            assert!(verify
                .staged(Registry::Cargo, Path::new("cargo/.."))
                .is_none());
            assert!(verify.staged(Registry::Cargo, &live.path).is_none());
            #[cfg(unix)]
            {
                std::os::unix::fs::symlink(root.path(), live.path.join("link"))?;
                assert!(verify.staged(Registry::Cargo, Path::new("link")).is_none());
            }
            let other_copy = root.path().join("other-copy");
            cache::register_copy(other, other_copy.clone());
            for isolated in [
                cache::acquire(&other_copy, Profile::Workspace)?,
                cache::acquire(&repo, Profile::ReadOnly)?,
            ] {
                assert_ne!(isolated.path, live.path);
                assert!(isolated.staged(Registry::Cargo, archive).is_none());
            }
            assert!(live.staged(Registry::Cargo, archive).is_none());
            Ok::<_, anyhow::Error>(verify)
        })
        .await?;
    drop(turn);
    let downloaded = guard.staged(Registry::Cargo, archive).unwrap();
    BuildCache::default()
        .scope(async {
            assert!(cache::source(&copy).is_none());
            cache::register_copy(repo, copy.clone());
            let isolated = cache::acquire(&copy, Profile::Workspace)?;
            assert_ne!(isolated.path, guard.path);
            assert!(isolated.staged(Registry::Cargo, archive).is_none());
            Ok::<_, anyhow::Error>(())
        })
        .await?;
    drop(guard);
    assert!(!downloaded.exists());
    Ok(())
}

#[cfg(unix)]
#[test]
fn managed_queries_are_bound_to_literal_tools_and_checked_files() {
    use std::os::unix::fs::symlink;
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap();
    fs::create_dir(root.join("src")).unwrap();
    fs::write(root.join("src/a.txt"), "sample").unwrap();
    fs::write(root.join("two words.txt"), "second").unwrap();
    fs::write(root.join(".env"), "private").unwrap();
    symlink(root.join("src/a.txt"), root.join("link")).unwrap();
    fs::hard_link(root.join(".env"), root.join("alias")).unwrap();
    for line in [
        "ls -la",
        "ls -lah src/",
        "ls -al .",
        "ls ./src",
        "grep -in sample src/a.txt",
        "grep -F 'sample words' src/a.txt",
        "sed -n '1,10p' src/a.txt",
        "head src/a.txt",
        "tail -10 src/a.txt",
        "cat -n src/a.txt",
        "wc -l src/a.txt 'two words.txt'",
    ] {
        assert!(!read_only_query(line, &root, &root), "{line}");
        assert!(query::review_only_query(line, &root, &root), "{line}");
        let cmd = query_command(line, &root, &root).unwrap();
        assert!(Path::new(cmd.as_std().get_program()).is_absolute());
    }
    for line in [
        "ls -R",
        "ls --help",
        "ls .git",
        "ls ../",
        "ls -la && touch marker",
        "ls -lA src/../src",
        "ls --hide=.env",
        "cat a.txt | sort",
        "cat 'two words.txt' .env",
        "grep -F test alias",
        "grep -r test src",
        "grep -f /etc/hosts src/a.txt",
        "sed -n '1,2p;w copy' src/a.txt",
        "sed -n '1,1001p' src/a.txt",
        "sed -n '1p' link",
        "sed -n '1p' $(pwd)",
        "sed -n '1p' src/a.txt > out",
        "rg --pre sh sample src/a.txt",
        "rg -f alias src/a.txt",
        "rg -n abc --pre",
        "rg --files --hidden",
        "rg --files /tmp",
        "rg -n 'abc' src/a.txt;ls",
        "rg -n \"$HOME\" src/a.txt",
        "rg -n abc src/a.txt\nls",
        "sh -c 'ls -a'",
        "cat /dev/null",
        "cat \"src/a.txt\"x",
        "./ls -la",
        "node src/a.txt",
    ] {
        assert!(!query::review_only_query(line, &root, &root), "{line}");
    }
    assert!(!query::review_only_query(
        "ls -la",
        root.parent().unwrap(),
        &root
    ));
    let command = "sed -n '1,10p' src/a.txt";
    fs::remove_file(root.join("src/a.txt")).unwrap();
    assert!(!query::review_only_query(command, &root, &root));
    let cmd = query_command(command, &root, &root).unwrap();
    assert_eq!(cmd.as_std().get_program(), "/usr/bin/sed");
    assert_eq!(
        cmd.as_std().get_args().collect::<Vec<_>>(),
        ["-n", "1,10p", "src/a.txt"]
    );
}

#[test]
fn git_metadata_checks_are_not_blanket_git_approval() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    fs::create_dir(root.join(".git")).unwrap();
    fs::write(root.join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();
    fs::write(root.join("file"), "ordinary").unwrap();
    fs::write(root.join(".env"), "private").unwrap();
    for line in [
        "git status --short",
        "git status --porcelain=v1",
        "git status -sb",
        "git --no-pager diff --stat",
        "git diff --cached --name-only",
        "git diff -- file",
        "git branch --show-current",
        "git rev-parse --short HEAD",
        r#"git log --since="yesterday 18:00" --author=sample-user"#,
        "git --no-pager log --after='7 days ago' --until=now --no-merges --oneline --stat",
        r#"git log --all --since=2026-12-21 --author="Team Member" --date=short --pretty=format:'%h|%an|%ad|%s' --numstat"#,
        r#"git log --all --since="2026-12-22 00:00" --author='tester' --no-merges --pretty=format:'%h|%ad|%s' --date=format:'%m-%d'"#,
        r#"git log --since=yesterday --date=format:"%Y-%m-%d %H:%M:%S" --format="%h|%ad|%s""#,
    ] {
        assert!(!read_only_query(line, &root, &root));
        let cmd = query_command(line, &root, &root).unwrap();
        let path = Path::new(cmd.as_std().get_program());
        assert!(path.is_absolute());
        assert_eq!(
            report_log_query(line, &root, &root),
            path.is_file() && line.contains(" log "),
            "{line}"
        );
        assert_eq!(
            report_status_query(line, &root, &root),
            path.is_file() && line.contains(" status "),
            "{line}"
        );
        assert_eq!(
            query::review_only_query(line, &root, &root),
            path.is_file(),
            "{line}"
        );
    }
    for line in [
        "git status --ignored",
        "git diff",
        "git diff --cached",
        "git diff -- .env",
        "git diff -- ../file",
        "git diff -- file .env",
        "git diff --stat --output=output",
        "git diff --no-index --stat",
        "git diff --ext-diff --stat",
        "git log --format=raw",
        "git log --all --until=now",
        "git log --since=yesterday -p",
        "git log --since=yesterday --format=%G?",
        "git log --since=yesterday --date=format:'%n'",
        "git log --since=yesterday --date=format:'%Y'$(touch file)",
        "git log --since=yesterday --pretty=format:%s|cat",
        "git log --since=yesterday --output=out",
        "git log --since=yesterday --max-count=101",
        "git log --since=yesterday --ext-diff",
        "git log --since=yesterday -- ../file",
        "git log --since=yesterday HEAD..main",
        "git log --since=yesterday && git push",
        "git log --since=yesterday --author='$(pwd)'",
        "git log --since='yesterday 18:00'--all",
        "git log --since='yesterday 18:00",
        "git log --since=''",
        "git -C .. log --since=yesterday",
        "git show HEAD",
        "git ls-files --stage",
        "git status; git push",
        "git branch create",
        "git -c core.fsmonitor=sh status",
        "git --git-dir=/tmp status",
    ] {
        assert!(!report_log_query(line, &root, &root), "{line}");
        assert!(report_log_ids_command(line).is_none(), "{line}");
        assert!(!report_status_query(line, &root, &root), "{line}");
        assert!(!query::review_only_query(line, &root, &root), "{line}");
    }
}

#[test]
fn git_report_show_binds_one_hash_without_expanding_ordinary_permissions() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    fs::create_dir(root.join(".git")).unwrap();
    fs::write(root.join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();
    for line in [
        "git show abC01234",
        "git --no-pager show --no-color abC01234 --stat",
        "git show --format='%h %s' abC01234 --no-patch",
        "git show abC01234 --pretty=format: --numstat",
    ] {
        assert_eq!(report_show_commit(line), Some("abC01234"));
        let cmd = query_command(line, &root, &root).unwrap();
        let path = Path::new(cmd.as_std().get_program());
        assert!(path.is_absolute());
        assert_eq!(report_show_query(line, &root, &root), path.is_file());
        assert!(!report_show_query(line, root.parent().unwrap(), &root));
        assert!(!read_only_query(line, &root, &root));
        assert!(!review_only_query(line, &root, &root));
    }
    for line in [
        "git show HEAD",
        "git show 123abc",
        "git show 12345678901234567890123456789012345678901",
        "git show 1234567 9876543",
        "git show 1234567:.env",
        "git show 1234567 -- .env",
        "git show 1234567 --output=out",
        "git show 1234567 --ext-diff",
        "git show 1234567 --textconv",
        "git show 1234567 --format=%G?",
        "git show 1234567 --format='%h|%s' > out",
        "git show 1234567 --no-patch && git show 1234567 --stat",
        "git -c diff.external=custom show 1234567",
        "git -C ../other show 1234567",
        "git status --short",
    ] {
        assert_eq!(report_show_commit(line), None, "{line}");
        assert!(!report_show_query(line, &root, &root), "{line}");
    }
    for line in [
        "git status",
        "git status --short -- file",
        "git status --short && pwd",
    ] {
        assert!(!report_status_query(line, &root, &root), "{line}");
    }
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn report_log_filters_the_private_git_history_by_time_and_author() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap().join("agent-token");
    fs::create_dir(&root).unwrap();
    let git = |args: &[&str], author: &str, date: &str| {
        let result = std::process::Command::new("/usr/bin/git")
            .current_dir(&root)
            .env_clear()
            .env("HOME", &root)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_AUTHOR_DATE", date)
            .env("GIT_COMMITTER_DATE", date)
            .env("PATH", "/usr/bin:/bin")
            .args([
                "-c",
                &format!("user.name={author}"),
                "-c",
                "user.email=test@example.invalid",
            ])
            .args(args)
            .output()
            .unwrap();
        assert!(
            result.status.success(),
            "{}",
            String::from_utf8_lossy(&result.stderr)
        );
        String::from_utf8(result.stdout).unwrap().trim().to_owned()
    };
    git(&["init", "-q"], "Test", "");
    for (author, date, message) in [
        ("Test User", "2026-12-28 17:59:00 +0800", "previous"),
        ("Other", "2026-12-28 18:01:00 +0800", "ignored"),
        ("Test User", "2026-12-29 17:59:00 +0800", "delivered"),
        ("Test User", "2026-12-29 18:01:00 +0800", "next"),
    ] {
        fs::write(root.join("file"), format!("{message}\n")).unwrap();
        git(&["add", "file"], author, date);
        git(&["commit", "-qm", message], author, date);
    }
    let expected = git(&["rev-parse", "HEAD~1"], "Test", "");
    for name in [
        ".env",
        "nested/.EnV.local",
        "nested/.ssh/key",
        "nested/token.KEY",
        "nested/credentials.json",
        "nested/sub/credentials/file",
        ".env ",
    ] {
        let path = root.join(name);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, "protected-value\n").unwrap();
    }
    fs::write(root.join("file"), "published\n").unwrap();
    git(&["add", "-f", "."], "Test", "");
    git(
        &["commit", "-qm", "report changes"],
        "Test",
        "2026-12-30 18:01:00 +0800",
    );
    let head = git(&["rev-parse", "HEAD"], "Test", "");
    let blob = git(&["rev-parse", "HEAD:.env"], "Test", "");
    fs::write(root.join("file"), "uncommitted\n").unwrap();
    fs::write(root.join(".git/config"), "[broken\n").unwrap();
    let line = r#"git log --since="2026-12-28 18:00 +0800" --until='2026-12-29 18:00 +0800' --author="Test User" --all --no-merges --pretty=format:"%an|%s" --numstat"#;
    assert!(report_log_query(line, &root, &root));
    assert!(review_only_query(line, &root, &root));
    assert!(!reviewable_inspection(line, &root, &root));
    assert!(!review_only_query(line, root.parent().unwrap(), &root));
    let mut cmd = query_command(line, &root, &root).unwrap();
    assert!(Path::new(cmd.as_std().get_program()).ends_with("git"));
    cmd.current_dir(&root).env("PATH", &root);
    let _lease = confine(&mut cmd, &root, Profile::ReadOnly).unwrap();
    let result = cmd.output().await.unwrap();
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    assert_eq!(
        String::from_utf8(result.stdout).unwrap().trim(),
        "Test User|delivered\n1\t1\tfile"
    );
    let ids = report_log_ids_command(line).unwrap();
    assert!(report_log_query(&ids, &root, &root));
    for (command, expected) in [
        (ids, expected),
        ("git status --short".into(), "M file".into()),
        (format!("git show {}", &head[..8]), "+published".into()),
        (format!("git show {head} --stat"), "1 file changed".into()),
        (
            format!("git show {head} --no-patch --format=%s"),
            "report changes".into(),
        ),
        (format!("git show {blob}"), String::new()),
    ] {
        let mut cmd = query_command(&command, &root, &root).unwrap();
        cmd.current_dir(&root).env("PATH", &root);
        let _guard = confine(&mut cmd, &root, Profile::ReadOnly).unwrap();
        let result = cmd.output().await.unwrap();
        let output = String::from_utf8(result.stdout).unwrap();
        assert_eq!(
            result.status.success(),
            !expected.is_empty(),
            "{command}: {}",
            String::from_utf8_lossy(&result.stderr)
        );
        assert!(output.contains(&expected), "{command}: {output}");
        assert!(!output.contains("protected-value"), "{command}: {output}");
        if command.starts_with("git log") || command.contains("--no-patch") {
            assert_eq!(output.trim(), expected);
        }
    }
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn reviewed_git_inspection_uses_private_metadata_and_ignores_local_config() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    fs::write(root.join("file"), "original\n").unwrap();
    for args in [["init", "-q"], ["add", "file"]] {
        let status = std::process::Command::new("/usr/bin/git")
            .current_dir(&root)
            .env_clear()
            .env("HOME", &root)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("PATH", "/usr/bin:/bin")
            .args(args)
            .status()
            .unwrap();
        assert!(status.success());
    }
    fs::write(root.join("file"), "modified\n").unwrap();
    // Git fails before dispatch if it parses this malformed configuration.
    fs::write(root.join(".git/config"), "[broken\n").unwrap();
    for (line, expected) in [
        ("git status --short", "file"),
        ("git diff --stat", "file"),
        ("git diff -- file", "+modified"),
    ] {
        assert!(review_only_query(line, &root, &root));
        let mut cmd = query_command(line, &root, &root).unwrap();
        cmd.current_dir(&root).env("PATH", &root);
        let _lease = confine(&mut cmd, &root, Profile::ReadOnly).unwrap();
        let result = cmd.output().await.unwrap();
        assert!(
            result.status.success(),
            "{line}: {}",
            String::from_utf8_lossy(&result.stderr)
        );
        assert!(
            String::from_utf8_lossy(&result.stdout).contains(expected),
            "{line}"
        );
    }
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn managed_queries_run_read_only_with_no_project_helpers() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    fs::write(root.join("a.txt"), "first\nneedle here\nthird\n").unwrap();
    let mut cases = vec![
        ("grep -n 'needle here' a.txt", "2:needle here"),
        ("sed -n '2p' a.txt", "needle here"),
        ("ls -la", "a.txt"),
    ];
    if query::review_only_query("rg --files", &root, &root) {
        cases.push(("rg -n needle a.txt", "2:needle here"));
        cases.push(("rg --files", "a.txt"));
    }
    for (line, expected) in cases {
        assert!(query::review_only_query(line, &root, &root), "{line}");
        let mut cmd = query_command(line, &root, &root).unwrap();
        cmd.current_dir(&root).env("PATH", &root);
        let _lease = confine(&mut cmd, &root, Profile::ReadOnly).unwrap();
        let result = cmd.output().await.unwrap();
        assert!(
            result.status.success(),
            "{line}: {}",
            String::from_utf8_lossy(&result.stderr)
        );
        assert!(
            String::from_utf8_lossy(&result.stdout).contains(expected),
            "{line}"
        );
    }
}

#[test]
fn queries_bind_the_complete_argv_and_target() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    fs::write(root.join("a.txt"), "test").unwrap();
    assert_eq!(
        read_only_query("echo ok", &root, &root),
        cfg!(any(unix, windows))
    );
    assert_eq!(read_only_query("type a.txt", &root, &root), cfg!(windows));
    for line in [
        "pwd",
        "ls -1",
        "cat a.txt",
        "wc -l a.txt",
        "head -n 2 a.txt",
    ] {
        assert_eq!(read_only_query(line, &root, &root), cfg!(unix), "{line}");
    }
    for line in [
        "echo hi > f",
        "echo -e",
        "echo hello && dir",
        "type ../private",
        "cat .env",
        "cat ../a.txt",
        "ls /",
        "find . -exec cmd",
        "cat a.txt | wc",
        "node a.txt",
        "cat a.txt && pwd",
        "ls $HOME",
        "ls --help",
        "ls *.txt",
        "cat a.txt\nls",
        "git branch -d name",
    ] {
        assert!(!read_only_query(line, &root, &root), "{line}");
    }
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(root.join("a.txt"), root.join("link")).unwrap();
        assert!(!read_only_query("cat link", &root, &root));
        // Even if an approved file vanishes, execution retains the read-only
        // program and cannot be reclassified into a general writable shell.
        fs::remove_file(root.join("a.txt")).unwrap();
        assert!(query_command("cat a.txt", &root, &root).is_some());
    }
}
#[test]
fn rejects_unsafe_roots_and_does_not_inherit_secrets() {
    let dir = tempfile::tempdir().unwrap();
    let mut cmd = Command::new(if cfg!(windows) { "cmd" } else { "sh" });
    cmd.current_dir(dir.path().parent().unwrap());
    assert!(confine(&mut cmd, dir.path(), Profile::Workspace).is_err());
    #[cfg(unix)]
    assert!(validate_root(Path::new("/")).is_err());
    for name in [
        "config/.env",
        "a/.AWS/credentials",
        ".git/config",
        "id_ed25519",
        "sub/private.PEM",
    ] {
        assert!(sensitive_path(Path::new(name)));
    }
}

#[tokio::test]
async fn model_relay_requires_a_matching_proof_from_the_local_listener() {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    use tokio::time::{timeout, Duration};

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let proof = "a1".repeat(32);
    for ticket in [
        port.to_string(),
        format!("{port}:short"),
        format!("{port}:{}", "z".repeat(64)),
    ] {
        assert!(proxy::verify_relay(OsStr::new(&ticket)).is_err());
    }
    for (response, accepted) in [
        (
            format!("HTTP/1.1 204 No Content\r\nX-WorldBase-Proof: {proof}\r\n\r\n"),
            true,
        ),
        (
            format!(
                "HTTP/1.1 204 No Content\r\nX-WorldBase-Proof: {}\r\n\r\n",
                "b2".repeat(32)
            ),
            false,
        ),
        ("HTTP/1.1 204 No Content\r\n\r\n".to_owned(), false),
        (
            format!("HTTP/1.1 204 No Content\r\n\r\nX-WorldBase-Proof: {proof}\r\n"),
            false,
        ),
        (
            format!("HTTP/1.1 200 OK\r\nX-WorldBase-Proof: {proof}\r\n\r\n"),
            false,
        ),
    ] {
        let ticket = format!("{port}:{proof}");
        let probe = tokio::task::spawn_blocking(move || proxy::verify_relay(OsStr::new(&ticket)));
        let (mut socket, _) = timeout(Duration::from_secs(4), listener.accept())
            .await
            .unwrap()
            .unwrap();
        let mut lines = BufReader::new(&mut socket).lines();
        assert_eq!(
            lines.next_line().await.unwrap().unwrap(),
            "HEAD /_worldbase/verify HTTP/1.0"
        );
        while let Some(line) = lines.next_line().await.unwrap() {
            if line.is_empty() {
                break;
            }
            assert!(!line.contains(&proof));
        }
        socket.write_all(response.as_bytes()).await.unwrap();
        drop(socket);
        assert_eq!(probe.await.unwrap().ok(), accepted.then_some(port));
    }
}

#[tokio::test]
async fn claude_agents_without_relay_use_their_own_task_tmpdir() {
    let work = tempfile::tempdir().unwrap();
    let mut cmd = Command::new(env::current_exe().unwrap());
    cmd.env("CLAUDE_CONFIG_DIR", work.path());
    let key = OsStr::new("CLAUDE_CODE_TMPDIR");
    for writable in [false, true] {
        let (plan, lease) = prepare(&cmd, work.path(), Profile::Agent { writable }).unwrap();
        let scratch = lease._scratch.path().canonicalize().unwrap();
        assert_eq!(plan.vars[key], scratch.as_os_str());
        assert!(plan.write.contains(&scratch));
        assert!(lease._proxy.is_some());
        assert!(!plan.vars.contains_key(OsStr::new("ANTHROPIC_BASE_URL")));
    }
    for profile in [
        Profile::ReadOnly,
        Profile::Workspace,
        Profile::Install,
        Profile::Preview(4321),
        Profile::Mcp,
    ] {
        let (plan, _lease) = prepare(&cmd, work.path(), profile).unwrap();
        assert!(!plan.vars.contains_key(key), "{profile:?}");
    }
}

#[cfg(target_os = "macos")]
async fn run(dir: &Path, profile: Profile, script: &str) -> std::process::Output {
    let mut cmd = Command::new("/bin/sh");
    cmd.current_dir(dir).args(["-c", script]);
    let _guard = confine(&mut cmd, dir, profile).unwrap();
    cmd.output().await.unwrap()
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn seatbelt_enforces_boundary_for_child_and_grandchild() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("work \"project\"");
    fs::create_dir(&root).unwrap();
    fs::write(dir.path().join("private.txt"), "outside").unwrap();
    fs::write(root.join(".env"), "sensitive").unwrap();
    fs::write(root.join(".EnV.local"), "sensitive").unwrap();
    fs::create_dir(root.join(".git")).unwrap();
    std::os::unix::fs::symlink(dir.path().join("private.txt"), root.join("link")).unwrap();
    let r = run(
        &root,
        Profile::Workspace,
        "echo ok > a && cat a && echo yes > \"$TMPDIR/temp\"",
    )
    .await;
    assert!(r.status.success(), "{}", String::from_utf8_lossy(&r.stderr));
    for script in [
        "cat .env",
        "cat .EnV.local",
        "cat link",
        "cat ../private.txt",
        "echo bad > .git/config",
        "sh -c 'echo bad > ../other.txt'",
        "node -e \"require('fs').readFileSync('../private.txt')\"",
    ] {
        let r = run(&root, Profile::Workspace, script).await;
        assert!(
            !r.status.success(),
            "{script}: {}",
            String::from_utf8_lossy(&r.stdout)
        );
    }
    let r = run(&root, Profile::ReadOnly, "echo change > a").await;
    assert!(!r.status.success());
    assert_eq!(fs::read_to_string(root.join("a")).unwrap(), "ok\n");
    assert!(!dir.path().join("other.txt").exists());
    let r = run(
        &root,
        Profile::ReadOnly,
        "node -e \"console.log(require('fs').readFileSync('a','utf8').trim())\"",
    )
    .await;
    assert!(r.status.success(), "{}", String::from_utf8_lossy(&r.stderr));
    assert_eq!(r.stdout, b"ok\n");
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn job_cannot_dial_host_and_can_only_bind_the_selected_preview_port() {
    let dir = tempfile::tempdir().unwrap();
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let script=format!("node -e \"require('net').connect({port},'127.0.0.1').on('connect',()=>process.exit(2)).on('error',err=>process.exit(err.code==='EPERM'||err.code==='EACCES'?0:3))\"");
    for profile in [
        Profile::Workspace,
        Profile::ReadOnly,
        Profile::Install,
        Profile::Mcp,
    ] {
        let result = run(dir.path(), profile, &script).await;
        assert!(
            result.status.success(),
            "{profile:?} {:?}: {}",
            result.status,
            String::from_utf8_lossy(&result.stderr)
        );
    }
    drop(listener);
    let script = format!(
        "node -e \"require('net').createServer().listen({port},'127.0.0.1',()=>process.exit(0))\""
    );
    let denied = run(dir.path(), Profile::Workspace, &script).await;
    assert!(!denied.status.success());
    let allowed = run(dir.path(), Profile::Preview(port), &script).await;
    assert!(
        allowed.status.success(),
        "{}",
        String::from_utf8_lossy(&allowed.stderr)
    );
}

#[cfg(unix)]
#[test]
fn local_approvals_exclude_hard_links_large_outputs_and_git() {
    let work = tempfile::tempdir().unwrap();
    let root = work.path();
    fs::write(root.join(".env"), "not-a-real-secret").unwrap();
    fs::hard_link(root.join(".env"), root.join("alias")).unwrap();
    fs::File::create(root.join("large"))
        .unwrap()
        .set_len(3 * 1024 * 1024)
        .unwrap();
    for cmd in ["cat alias", "cat large", "git status", "git diff"] {
        assert!(!read_only_query(cmd, root, root), "{cmd}");
    }
    assert!(query_command("git status", root, root).is_some());
    assert!(query_command("git status && echo changed", root, root).is_none());
}

#[cfg(target_os = "macos")]
#[test]
fn supervisor_does_not_inherit_task_environment_or_use_its_search_path() {
    let work = tempfile::tempdir().unwrap();
    let mut cmd = Command::new("sh");
    cmd.arg("-c")
        .arg("echo scope")
        .env("CUSTOM", "fake-sentinel")
        .env("PATH", work.path());
    cmd.current_dir(work.path());
    let (plan, mut lease) = prepare(&cmd, work.path(), Profile::Workspace).unwrap();
    let supervisor = mxc::launcher(&plan, &mut lease).unwrap();
    assert!(supervisor
        .as_std()
        .get_args()
        .all(|arg| !arg.to_string_lossy().contains("fake-sentinel")));
    assert!(supervisor
        .as_std()
        .get_envs()
        .all(|(key, value)| key != "CUSTOM"
            && !(key == "PATH" && value == Some(work.path().as_os_str()))));
    let descriptor = lease.descriptor.as_ref().unwrap().path().to_owned();
    assert!(!descriptor.starts_with(work.path()));
    assert!(fs::read_to_string(&descriptor)
        .unwrap()
        .contains("fake-sentinel"));
    drop(lease);
    assert!(!descriptor.exists());
}

#[cfg(unix)]
const GIT_SUMMARY: &str = r#"git log --oneline -15 && echo "---DIFFSTAT---" && git diff --stat && echo "---STAGED---" && git diff --cached --stat"#;

#[cfg(unix)]
#[test]
fn sequences_need_review_and_revalidate_the_whole_proposal_at_launch() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap();
    fs::write(root.join("a.txt"), "original").unwrap();
    fs::write(root.join(".env"), "private").unwrap();
    fs::create_dir(root.join(".git")).unwrap();
    fs::write(root.join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();
    for line in [
        "pwd && ls -la",
        "sed -n '1,2p' a.txt && cat a.txt",
        "pwd && echo '---结果---' && wc -l a.txt",
    ] {
        assert!(reviewable_sequence(line, &root, &root), "{line}");
        assert!(!review_only_query(line, &root, &root), "{line}");
        assert!(!read_only_query(line, &root, &root), "{line}");
        let cmd = query_command(line, &root, &root).unwrap();
        assert!(prepare(&cmd, &root, Profile::Workspace).is_err());
        let (plan, _lease) = prepare(&cmd, &root, Profile::ReadOnly).unwrap();
        assert!(!plan.vars.contains_key(OsStr::new("GIT_DIR")));
        assert!(!plan.write.contains(&root));
        assert_eq!(plan.program, Path::new("/bin/sh"));
        let script = plan.args[1].to_str().unwrap();
        assert!(script
            .chars()
            .all(|c| c.is_ascii_digit() || " \"${}&".contains(c)));
        assert!(!script.contains("a.txt"));
    }
    for line in [
        "git log --oneline -15",
        "git log --oneline -15 && git push",
        "git log --oneline -101 && pwd",
        "git log --oneline --output=out && pwd",
        "git --git-dir=/tmp status && pwd",
        "git diff --cached && pwd",
        "git diff --stat -- ../other && pwd",
        "pwd && git status -- .env",
        "pwd && git --no-pager log --format=raw",
        "pwd && git log --oneline",
        "pwd && cat .env",
        "pwd && cat ../other",
        "pwd && cat .git/config",
        "ls && echo ---X--- > marker && pwd",
        "pwd && echo -n && ls",
        "pwd && echo '---X---' && rm a.txt",
        "pwd && echo ---$(pwd)--- && ls",
        "ls && echo '---A&&B---' && pwd",
        "pwd; ls",
        "ls || pwd",
        "pwd | ls",
        "pwd &&",
        "&& pwd",
        "pwd &&&& ls",
        "pwd && \nls",
        "pwd && pwd && pwd && pwd && pwd && pwd && pwd && pwd && pwd",
    ] {
        assert!(!reviewable_sequence(line, &root, &root), "{line}");
        assert!(!review_only_query(line, &root, &root), "{line}");
    }
    let line = "pwd && cat a.txt";
    assert!(!reviewable_sequence(line, root.parent().unwrap(), &root));
    let mut tampered = query_command(line, &root, &root).unwrap();
    tampered.arg("extra");
    assert!(prepare(&tampered, &root, Profile::ReadOnly).is_err());
    fs::remove_file(root.join("a.txt")).unwrap();
    assert!(!reviewable_sequence(line, &root, &root));
    let missing = query_command(line, &root, &root).unwrap();
    assert!(prepare(&missing, &root, Profile::ReadOnly).is_err());
    std::os::unix::fs::symlink(root.join(".env"), root.join("a.txt")).unwrap();
    assert!(prepare(&missing, &root, Profile::ReadOnly).is_err());
    assert!(!reviewable_sequence(line, &root, &root));
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn reviewed_sequence_runs_in_order_with_private_git_and_short_circuits() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap().join("a repo");
    fs::create_dir(&root).unwrap();
    fs::write(root.join("file"), "original\n").unwrap();
    for args in [
        vec!["init", "-q"],
        vec!["add", "file"],
        vec![
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@example.invalid",
            "commit",
            "-qm",
            "first-commit",
        ],
        vec!["add", "staged"],
    ] {
        if args.last() == Some(&"staged") {
            fs::write(root.join("staged"), "new\n").unwrap();
        }
        let out = std::process::Command::new("/usr/bin/git")
            .args(args)
            .current_dir(&root)
            .env_clear()
            .env("HOME", &root)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("PATH", "/usr/bin:/bin")
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
    }
    fs::write(root.join("file"), "modified\n").unwrap();
    fs::write(root.join(".git/config"), "[broken\n").unwrap();
    fs::write(root.join("two words.txt"), "one\ntwo\n").unwrap();
    let index = fs::read(root.join(".git/index")).unwrap();
    for (line, expected, success) in [
        (
            GIT_SUMMARY,
            vec![
                "first-commit",
                "---DIFFSTAT---",
                "file",
                "---STAGED---",
                "staged",
            ],
            true,
        ),
        (
            "git status --short && git log --oneline -5",
            vec!["file", "first-commit"],
            true,
        ),
        ("pwd && ls -la", vec!["a repo", "two words.txt"], true),
        (
            "cat 'two words.txt' && sed -n '1p' file",
            vec!["one", "two", "modified"],
            true,
        ),
        (
            "grep never_matches file && git log --oneline -5",
            vec![],
            false,
        ),
    ] {
        assert!(reviewable_sequence(line, &root, &root), "{line}");
        assert!(!review_only_query(line, &root, &root));
        assert!(!read_only_query(line, &root, &root));
        let mut cmd = query_command(line, &root, &root).unwrap();
        cmd.current_dir(&root).env("PATH", &root);
        let _lease = confine(&mut cmd, &root, Profile::ReadOnly).unwrap();
        let output = cmd.output().await.unwrap();
        assert_eq!(
            output.status.success(),
            success,
            "{line}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        let mut rest = std::str::from_utf8(&output.stdout).unwrap();
        if !success {
            assert!(rest.is_empty());
        }
        for needle in expected {
            rest = rest
                .split_once(needle)
                .unwrap_or_else(|| panic!("{line}: missing {needle} in {rest}"))
                .1;
        }
    }
    assert_eq!(index, fs::read(root.join(".git/index")).unwrap());
}

#[cfg(unix)]
const INSPECT_REFS: &str = r#"echo "HEAD=$(cat .git/HEAD 2>&1)"; echo "dev=$(cat .git/refs/heads/dev 2>&1)"; echo "origin/dev=$(cat .git/refs/remotes/origin/dev 2>&1)"; echo "master=$(cat .git/refs/heads/master 2>&1)"; echo "origin/master=$(cat .git/refs/remotes/origin/master 2>&1)"; echo "---LOG HEAD tail---"; tail -15 .git/logs/HEAD 2>&1; echo "---packed-refs---"; grep -E 'refs/(heads|remotes)/' .git/packed-refs 2>&1 | head; echo "---index mtime---"; ls -la .git/index .git/ORIG_HEAD .git/MERGE_HEAD 2>&1"#;

#[cfg(unix)]
fn inspection_repo(root: &Path) {
    for dir in [".git/refs/heads", ".git/refs/remotes/origin", ".git/logs"] {
        fs::create_dir_all(root.join(dir)).unwrap();
    }
    for (name, text) in [
        (".git/HEAD", "ref: refs/heads/dev\n"),
        (".git/refs/heads/dev", "1234\n"),
        (".git/refs/remotes/origin/dev", "5678\n"),
        (".git/logs/HEAD", "latest checkout\n"),
        (
            ".git/packed-refs",
            "1234 refs/heads/dev\n5678 refs/remotes/origin/dev\n8888 refs/tags/tag\n",
        ),
        (".git/index", "index bytes must stay private"),
        (".git/config", "private"),
        (".env", "protected"),
        ("file.txt", "third\nfirst\nsecond\n"),
    ] {
        fs::write(root.join(name), text).unwrap();
    }
}

#[cfg(unix)]
#[test]
fn absent_ordinary_inputs_are_optional_only_before_a_fallback() {
    use std::os::unix::fs::symlink;
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    fs::write(root.join("spare.txt"), "sample").unwrap();
    fs::create_dir(root.join("src")).unwrap();
    symlink("src", root.join("link")).unwrap();
    symlink("gone", root.join("dangling")).unwrap();
    for line in [
        "cat src/missing 2>/dev/null || head -n 1 spare.txt",
        "wc -l missing || cat spare.txt",
    ] {
        assert!(reviewable_inspection(line, &root, &root), "{line}");
        let cmd = query_command(line, &root, &root).unwrap();
        assert!(prepare(&cmd, &root, Profile::ReadOnly).is_ok());
    }
    for file in [
        "../absent",
        "absent/leaf",
        ".env",
        "link/missing",
        "dangling",
        "/absent",
    ] {
        let line = format!("cat {file} || cat spare.txt");
        assert!(!reviewable_inspection(&line, &root, &root), "{line}");
    }
    let line = "cat missing || cat spare.txt";
    let cmd = query_command(line, &root, &root).unwrap();
    symlink("spare.txt", root.join("missing")).unwrap();
    assert!(prepare(&cmd, &root, Profile::ReadOnly).is_err());
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn missing_input_runs_the_declared_fallback_in_the_read_only_sandbox() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    fs::write(root.join("spare.txt"), "fallback\ncode-614\nlast\n").unwrap();
    let line = "cat missing.txt 2>/dev/null || head -n 2 spare.txt";
    let mut cmd = query_command(line, &root, &root).unwrap();
    cmd.current_dir(&root);
    let _lease = confine(&mut cmd, &root, Profile::ReadOnly).unwrap();
    let out = cmd.output().await.unwrap();
    assert!(out.status.success());
    assert_eq!(out.stdout, b"fallback\ncode-614\n");
    assert!(out.stderr.is_empty());
    assert!(!root.join("missing.txt").exists());
}

#[cfg(unix)]
#[test]
fn review_inspections_bind_every_input_and_never_stage_index_contents() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    inspection_repo(&root);
    for command in [
        INSPECT_REFS,
        GIT_SUMMARY,
        "ls; pwd",
        "sed -n '1p' file.txt; cat file.txt | head -n 1",
        "echo \"branch=$(cat .git/HEAD)\"",
        "cat .git/refs/heads/missing 2>&1",
        "cat file.txt | grep -F first | head -1",
        "git diff --stat; echo '---STAGED---'; git diff --cached --stat",
        "git diff --stat && echo \"===STAGED===\" && git diff --cached --stat",
        "git status --short && echo '待推送:' && git log --oneline origin/dev..HEAD",
        "git log --oneline @{upstream}..HEAD",
        "git log --oneline origin/HEAD..HEAD 2>/dev/null || git log --oneline @{u}..HEAD 2> /dev/null",
        "git diff --stat origin/dev...HEAD | head -30",
        "git log --oneline -15",
        "pwd || ls",
        "ls .git",
        "ls -la .git/index .git/ORIG_HEAD .git/MERGE_HEAD 2>&1",
    ] {
        assert!(reviewable_inspection(command, &root, &root), "{command}");
        assert!(!review_only_query(command, &root, &root), "{command}");
        assert!(!read_only_query(command, &root, &root), "{command}");
    }
    for command in [
        "cat .git/config",
        "cat .git/hooks/pre-commit",
        "cat .git/index",
        "tail .git/index 2>&1",
        "ls -la .git/config .git/HEAD",
        "cat .git/refs/heads/../../../.env",
        "cat .git/refs/heads/.env",
        "cat .git/refs/heads/sensitive.key",
        "cat .git/refs/heads/demo; cat .env",
        "echo \"HEAD=$(cat .git/config 2>&1)\"",
        "echo \"HEAD=$(cat .git/HEAD; pwd)\"",
        "echo \"HEAD=$(cat .git/HEAD 2>file)\"",
        "echo \"HEAD=$(cat .git/HEAD | sh)\"",
        "echo \"HEAD=$(cat .git/HEAD)$(pwd)\"",
        "cat file.txt | sh",
        "cat file.txt | head ../file",
        "pwd || git push",
        "git log --oneline @{u}..HEAD || cat .git/config",
        "git log --oneline @{u}..HEAD || git log --oneline --output=log",
        "git log --oneline origin/HEAD..HEAD 2>/dev/null || git pull",
        "git log --oneline origin/HEAD..HEAD 2>/dev/null; curl example.invalid",
        "git status || echo ===OK=== >out",
        "git status 2>/dev/nullx || ls",
        "git status 2>/dev/null 2> ./out || ls",
        "git status 2>&1 2>/dev/null || ls",
        "git status 2>/dev/null ||",
        "git status ||| ls",
        "git status && echo \"===`pwd`===\" && ls",
        "git status && echo \"===$(pwd)===\" && ls",
        "git status && echo \"===x===\"anything && ls",
        "cat file.txt | sed -n '1w file'",
        "git status; git push",
        "pwd; rm file.txt",
        "pwd; cat file.txt 2>&1 > out",
        "cat file.txt | grep -f .env",
        "cat file.txt | head; echo -e escape",
        "grep -E 'refs/(heads|remotes)/' .git/packed-refs 2>&1 | head >out",
        "cat .git/refs/other/a",
        "cat .git/logs/refs/heads/dev",
        "ls -la .git/index .git/hooks",
    ] {
        assert!(!reviewable_inspection(command, &root, &root), "{command}");
    }
    let cmd = query_command(INSPECT_REFS, &root, &root).unwrap();
    let (plan, _lease) = prepare(&cmd, &root, Profile::ReadOnly).unwrap();
    assert!(!plan.vars.contains_key(OsStr::new("GIT_DIR")));
    let script = plan.args[1].to_str().unwrap();
    assert!(!script.contains(".git/") && !script.contains("HEAD="));
    let copy = Path::new(&plan.vars[OsStr::new("TMPDIR")]).join("inspection/.git");
    let index = fs::read(copy.join("index")).unwrap();
    assert_eq!(
        index,
        vec![0; fs::metadata(root.join(".git/index")).unwrap().len() as usize]
    );
    assert!(!copy.join("config").exists());
    assert!(!copy.join("ORIG_HEAD").exists());
    assert!(prepare(&cmd, &root, Profile::Workspace).is_err());
    std::os::unix::fs::symlink(root.join(".env"), root.join(".git/ORIG_HEAD")).unwrap();
    assert!(prepare(&cmd, &root, Profile::ReadOnly).is_err());
    assert!(!reviewable_inspection(INSPECT_REFS, &root, &root));
    fs::hard_link(root.join(".env"), root.join(".git/MERGE_HEAD")).unwrap();
    assert!(!reviewable_inspection("cat .git/MERGE_HEAD", &root, &root));
    std::os::unix::fs::symlink(&root, root.join(".git/refs/heads/link")).unwrap();
    assert!(!reviewable_inspection(
        "cat .git/refs/heads/link/file.txt",
        &root,
        &root
    ));
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn inspection_reports_real_refs_and_missing_files_and_preserves_ls_display() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    inspection_repo(&root);
    let inspect = |line: &str| {
        assert!(reviewable_inspection(line, &root, &root), "{line}");
        let mut cmd = query_command(line, &root, &root).unwrap();
        cmd.current_dir(&root).env("PATH", &root);
        let guard = confine(&mut cmd, &root, Profile::ReadOnly).unwrap();
        async move {
            let _lease = guard;
            let out = cmd.output().await.unwrap();
            assert!(
                out.stderr.is_empty(),
                "{}",
                String::from_utf8_lossy(&out.stderr)
            );
            (out.status.success(), String::from_utf8(out.stdout).unwrap())
        }
    };
    let (success, output) = inspect(INSPECT_REFS).await;
    assert!(!success, "ls should report the missing merge marker");
    let mut rest = output.as_str();
    for expected in [
        "HEAD=ref: refs/heads/dev",
        "dev=1234",
        "origin/dev=5678",
        "master=cat: .git/refs/heads/master",
        "origin/master=cat: .git/refs/remotes/origin/master",
        "---LOG HEAD tail---",
        "latest checkout",
        "---packed-refs---",
        "1234 refs/heads/dev",
        "5678 refs/remotes/origin/dev",
        "---index mtime---",
    ] {
        rest = rest
            .split_once(expected)
            .unwrap_or_else(|| panic!("missing {expected} in {output}"))
            .1;
    }
    // Ordering of missing operands is determined by the platform's ls.
    for entry in ["ls: .git/ORIG_HEAD:", "ls: .git/MERGE_HEAD:", ".git/index"] {
        assert!(rest.contains(entry), "{rest}");
    }
    assert!(!output.contains("refs/tags") && !output.contains("private"));
    let (_, out) = inspect("cat file.txt | grep -F first | head -1; sed -n '3p' file.txt").await;
    assert_eq!(out, "first\nsecond\n");
    fs::write(root.join(".git/ORIG_HEAD"), "origin").unwrap();
    fs::write(root.join(".git/MERGE_HEAD"), "merge").unwrap();
    fs::set_permissions(root.join(".git/index"), fs::Permissions::from_mode(0o640)).unwrap();
    let file = fs::File::open(root.join(".git/index")).unwrap();
    file.set_modified(
        std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_600_000_000),
    )
    .unwrap();
    // Use the same sandbox for the direct reference listing so user/group
    // lookup and locale are identical to those available to the inspection.
    let mut reference = Command::new("/bin/ls");
    reference
        .args(["-la", ".git/index", ".git/ORIG_HEAD", ".git/MERGE_HEAD"])
        .current_dir(&root);
    let _guard = confine(&mut reference, &root, Profile::ReadOnly).unwrap();
    let ls = reference.output().await.unwrap();
    assert!(ls.status.success());
    let (success, out) = inspect("ls -la .git/index .git/ORIG_HEAD .git/MERGE_HEAD 2>&1").await;
    assert!(success);
    assert_eq!(out.as_bytes(), ls.stdout);
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn sandbox_status_and_ranges_follow_the_current_upstream_without_importing_config() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let git = |args: &[&str]| {
        let out = std::process::Command::new("/usr/bin/git")
            .current_dir(&root)
            .env_clear()
            .env("HOME", &root)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("PATH", "/usr/bin:/bin")
            .args([
                "-c",
                "user.name=Test",
                "-c",
                "user.email=test@example.invalid",
            ])
            .args(args)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        out.stdout
    };
    git(&["init", "-q", "-b", "topic/one"]);
    for i in 0..1024 {
        fs::write(root.join(format!("part-{i}.txt")), format!("base {i}\n")).unwrap();
    }
    git(&["add", "."]);
    git(&["commit", "-qm", "base"]);
    git(&["remote", "add", "upstream", "https://example.invalid/demo"]);
    git(&["update-ref", "refs/remotes/upstream/main", "HEAD"]);
    git(&["branch", "--set-upstream-to=upstream/main"]);
    fs::write(root.join("part-0.txt"), "local\n").unwrap();
    git(&["commit", "-am", "unpublished"]);
    fs::write(root.join("part-1.txt"), "working copy\n").unwrap();
    let cases = [
        "git status --short --branch",
        "git log --oneline @{u}..HEAD",
        "git diff --stat upstream/main..HEAD",
        "git diff --stat",
    ]
    .map(|line| {
        (
            line,
            git(&line.split_ascii_whitespace().skip(1).collect::<Vec<_>>()),
        )
    });
    // Git cannot even initialize if it were handed this config as-is.
    let config = root.join(".git/config");
    let mut source = fs::read_to_string(&config).unwrap();
    source.push_str("\n[broken\n");
    fs::write(&config, source).unwrap();
    for (line, expected) in cases {
        assert!(!expected.is_empty());
        let mut cmd = query_command(line, &root, &root).unwrap();
        cmd.current_dir(&root);
        let _guard = confine(&mut cmd, &root, Profile::ReadOnly).unwrap();
        let out = cmd.output().await.unwrap();
        assert!(
            out.status.success(),
            "{line}: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        assert_eq!(
            String::from_utf8(out.stdout),
            String::from_utf8(expected),
            "{line}"
        );
    }
}
