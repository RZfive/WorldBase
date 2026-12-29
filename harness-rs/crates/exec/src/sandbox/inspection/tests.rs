use super::*;
use std::os::unix::fs::symlink;

#[cfg(target_os = "macos")]
const STAT: &str = r#"stat -f "%Sp %Su %Sg %N" .git/config"#;
#[cfg(target_os = "linux")]
const STAT: &str = r#"stat -c "%A %U %G %n" .git/config"#;
const SECRET: &str = "sensitive test value";

fn fixture() -> (tempfile::TempDir, PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    fs::create_dir_all(root.join(".git/hooks")).unwrap();
    fs::write(root.join(".git/hooks/pre-commit"), SECRET).unwrap();
    let config = root.join(".git/config");
    fs::write(&config, SECRET).unwrap();
    fs::set_permissions(&config, fs::Permissions::from_mode(0o640)).unwrap();
    (dir, root)
}

#[test]
fn git_attributes_are_review_only_and_rechecked_without_config_access() {
    let (_dir, root) = fixture();
    let line = format!("ls -al .git; {STAT}");
    for allowed in ["ls .git", "ls -a .git/", "ls -la .git", STAT, &line] {
        assert!(reviewable_inspection(allowed, &root, &root), "{allowed}");
        assert!(!read_only_query(allowed, &root, &root));
        assert!(!review_only_query(allowed, &root, &root));
        assert!(!reviewable_inspection(
            allowed,
            &root.join(".git/hooks"),
            &root
        ));
    }
    let cmd = query_command(&line, &root, &root).unwrap();
    let (plan, _lease) = prepare(&cmd, &root, Profile::ReadOnly).unwrap();
    let scratch = Path::new(&plan.vars[OsStr::new("TMPDIR")]).join("inspection");
    assert!(!scratch.join(".git").exists());
    let list = fs::read_to_string(scratch.join(attributes::Report::LongAll.filename())).unwrap();
    assert!(list
        .lines()
        .any(|l| l.starts_with("-rw-r----- ") && l.ends_with(" config")));
    assert!(list
        .lines()
        .any(|l| l.starts_with("d") && l.ends_with(" hooks")));
    assert!(!list.contains(SECRET) && !list.contains("pre-commit"));
    let attrs = fs::read_to_string(scratch.join(attributes::Report::Config.filename())).unwrap();
    assert!(attrs.starts_with("-rw-r----- ") && attrs.ends_with(" .git/config\n"));
    assert!(!attrs.contains(SECRET));
    assert!(prepare(&cmd, &root, Profile::Workspace).is_err());
    let config = root.join(".git/config");
    fs::rename(&config, root.join("other")).unwrap();
    symlink(root.join("other"), &config).unwrap();
    assert!(!reviewable_inspection(STAT, &root, &root));
    assert!(prepare(&cmd, &root, Profile::ReadOnly).is_err());
    fs::remove_file(&config).unwrap();
    fs::hard_link(root.join("other"), &config).unwrap();
    assert!(prepare(&cmd, &root, Profile::ReadOnly).is_err());
}

#[test]
fn git_attributes_forbid_recursion_untrusted_paths_and_formats() {
    let (_dir, root) = fixture();
    for line in [
        "ls -R .git",
        "ls -L .git",
        "ls -la .git/hooks/",
        "ls -la .git .env",
        "ls -la .git/../.git",
        "ls -la .git; cat .git/config",
        "stat -f '%Sp %Su %Sg %N' .git/hooks/pre-commit",
        "stat -c '%A %U %G %n' .git/../.env",
        "stat -f '%Y' .git/config",
        "stat -c '%N' .git/config",
        "stat -L .git/config",
        &format!("{STAT} .env"),
        &format!("{STAT} >out"),
        &format!("{STAT} | sh"),
    ] {
        assert!(!reviewable_inspection(line, &root, &root), "{line}");
    }
    fs::write(root.join(".git/bad\nentry"), SECRET).unwrap();
    assert!(!reviewable_inspection("ls -la .git", &root, &root));
    fs::rename(root.join(".git"), root.join("other")).unwrap();
    symlink(root.join("other"), root.join(".git")).unwrap();
    assert!(!reviewable_inspection(STAT, &root, &root));
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn git_attribute_inspection_matches_native_stat_inside_seatbelt() {
    let (_dir, root) = fixture();
    let line = r#"ls -la; echo "===GIT==="; ls -la .git 2>&1 | head -30; echo "===PERM==="; stat -f "%Sp %Su %Sg %N" .git/config 2>&1"#;
    assert!(reviewable_inspection(line, &root, &root));
    let mut command = query_command(line, &root, &root).unwrap();
    command.current_dir(&root);
    let _lease = confine(&mut command, &root, Profile::ReadOnly).unwrap();
    let result = command.output().await.unwrap();
    assert!(result.status.success(), "{result:?}");
    let text = String::from_utf8(result.stdout).unwrap();
    assert!(text.contains("===GIT===\n") && text.contains(" config\n"));
    assert!(!text.contains(SECRET) && !text.contains("pre-commit"));
    let expected = Command::new("/usr/bin/stat")
        .current_dir(&root)
        .args(["-f", "%Sp %Su %Sg %N", ".git/config"])
        .output()
        .await
        .unwrap();
    assert!(expected.status.success());
    assert_eq!(
        text.split_once("===PERM===\n").unwrap().1.as_bytes(),
        expected.stdout
    );
}
