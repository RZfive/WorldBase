//! Preserve tracking information without giving Git the repository's config.
//! Only the host can read the file. Never follow includes, interpolate values,
//! copy a URL or forward arbitrary config keys.
use super::*;
use std::{io::Read, os::unix::fs::MetadataExt};

pub(super) fn project(
    args: &[OsString],
    git: &Path,
    view: &Path,
    vars: &mut BTreeMap<OsString, OsString>,
) {
    if !args.iter().any(|arg| {
        arg.to_str().is_some_and(|s| {
            s.contains("@{u}")
                || s.contains("@{upstream}")
                || super::super::shell_words(s).any(|word| word == "status")
        })
    }) {
        return;
    }
    // Missing, ambiguous or unsupported settings leave the upstream unset.
    // Git will report that condition for @{u}. Never guess origin/<branch>.
    let Some(entries) = tracking(git, view) else {
        return;
    };
    vars.insert("GIT_CONFIG_COUNT".into(), entries.len().to_string().into());
    for (i, (key, value)) in entries.into_iter().enumerate() {
        vars.insert(format!("GIT_CONFIG_KEY_{i}").into(), key.into());
        vars.insert(format!("GIT_CONFIG_VALUE_{i}").into(), value.into());
    }
}

fn tracking(git: &Path, view: &Path) -> Option<Vec<(String, String)>> {
    let head = fs::read_to_string(view.join("HEAD")).ok()?;
    let branch = head.trim_end().strip_prefix("ref: refs/heads/")?;
    if !ref_name(branch) {
        return None;
    }
    const MAX_CONFIG: u64 = 1024 * 1024;
    let file = snapshot::open_source(&git.join("config")).ok()?;
    let info = file.metadata().ok()?;
    if info.nlink() != 1 || info.len() > MAX_CONFIG {
        return None;
    }
    let mut text = String::new();
    let size = file.take(MAX_CONFIG + 1).read_to_string(&mut text).ok()?;
    if size as u64 > MAX_CONFIG || text.contains('\0') || text.lines().any(|l| l.ends_with('\\')) {
        return None;
    }
    let branch_fields = |key| {
        let mut values = values(&text, "branch", branch, key);
        let first = values.next()?;
        values.next().is_none().then_some(first)
    };
    let remote = branch_fields("remote")?;
    let merge = branch_fields("merge")?;
    if !(remote == "." || ref_name(remote)) || !ref_name(merge.strip_prefix("refs/heads/")?) {
        return None;
    }
    let mut result = vec![
        (format!("branch.{branch}.remote"), remote.to_owned()),
        (format!("branch.{branch}.merge"), merge.to_owned()),
    ];
    if remote != "." {
        // Forward one exact mapping for the tracked branch, including the
        // common wildcard refspec and non-default remote/branch names.
        let mut mappings =
            values(&text, "remote", remote, "fetch").filter_map(|spec| destination(spec, merge));
        let dest = mappings.next()?;
        if mappings.any(|other| other != dest) {
            return None;
        }
        result.push((format!("remote.{remote}.fetch"), format!("+{merge}:{dest}")));
    }
    Some(result)
}

// Only Git's ordinary [section "subsection"] form with literal values.
fn values<'a>(
    text: &'a str,
    section: &'a str,
    name: &'a str,
    key: &'a str,
) -> impl Iterator<Item = &'a str> {
    let mut active = false;
    text.lines().filter_map(move |line| {
        let line = line.split(['#', ';']).next()?.trim();
        if line.starts_with('[') {
            active = line
                .strip_prefix('[')?
                .strip_suffix(']')
                .and_then(|s| s.split_once(char::is_whitespace))
                .is_some_and(|(kind, sub)| {
                    kind.eq_ignore_ascii_case(section)
                        && sub
                            .trim()
                            .strip_prefix('"')
                            .and_then(|s| s.strip_suffix('"'))
                            == Some(name)
                });
            return None;
        }
        let (field, val) = line.split_once('=')?;
        let val = val.trim();
        (active && field.trim_end().eq_ignore_ascii_case(key)).then(|| {
            val.strip_prefix('"')
                .and_then(|s| s.strip_suffix('"'))
                .unwrap_or(val)
        })
    })
}

fn destination(spec: &str, merge: &str) -> Option<String> {
    let (src, dst) = spec.strip_prefix('+').unwrap_or(spec).split_once(':')?;
    let mapped = if let Some(prefix) = src.strip_suffix("/*") {
        let suffix = merge.strip_prefix(prefix)?.strip_prefix('/')?;
        format!("{}/{suffix}", dst.strip_suffix("/*")?)
    } else if src == merge {
        dst.to_owned()
    } else {
        return None;
    };
    ref_name(mapped.strip_prefix("refs/remotes/")?).then_some(mapped)
}

#[test]
fn project_only_the_current_tracking_mapping() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap();
    let git = root.join(".git");
    let view = root.join("git-view");
    fs::create_dir(&git).unwrap();
    fs::create_dir(&view).unwrap();
    fs::write(view.join("HEAD"), "ref: refs/heads/topic/patch\n").unwrap();
    let config = git.join("config");
    let text = r#"[branch "topic/patch"]
    remote = elsewhere
    merge = refs/heads/v1
[branch "main"]
    remote = origin
    merge = refs/heads/different
[remote "elsewhere"]
    url = https://user:secret@example.invalid
    fetch = +refs/heads/*:refs/remotes/work/*
[include]
    path = ~/private
[core]
    fsmonitor = something
"#;
    fs::write(&config, text).unwrap();
    let mut vars = BTreeMap::new();
    project(
        &["log".into(), "origin/HEAD..HEAD".into()],
        &git,
        &view,
        &mut vars,
    );
    assert!(vars.is_empty());
    let settings = tracking(&git, &view).unwrap();
    assert_eq!(
        settings,
        [
            ("branch.topic/patch.remote".into(), "elsewhere".into()),
            ("branch.topic/patch.merge".into(), "refs/heads/v1".into()),
            (
                "remote.elsewhere.fetch".into(),
                "+refs/heads/v1:refs/remotes/work/v1".into()
            ),
        ]
    );
    for invalid in [
        text.replace("refs/heads/v1", "refs/heads/../config"),
        text.replace("refs/remotes/work", "refs/heads/other"),
        text.replace("elsewhere", "file:///other"),
        text.replace("elsewhere", "other\n[http]"),
        text.replace(
            "remote = elsewhere",
            "remote = elsewhere\nremote = elsewhere",
        ),
    ] {
        fs::write(&config, invalid).unwrap();
        assert!(tracking(&git, &view).is_none());
    }
    fs::write(&config, text).unwrap();
    let linked = root.join("link");
    fs::hard_link(&config, &linked).unwrap();
    assert!(tracking(&git, &view).is_none());
    fs::remove_file(&config).unwrap();
    std::os::unix::fs::symlink(linked, &config).unwrap();
    assert!(tracking(&git, &view).is_none());
}
