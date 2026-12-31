//! A local file review is bound to one exact target and its pre-review state.
//! Do not send document text, patch bodies or snippets to the reviewer.
use regex::Regex;
use serde_json::{json, Value};
use std::{
    collections::hash_map::RandomState,
    fs::Metadata,
    hash::{BuildHasher, Hash, Hasher},
    io::Read,
    path::{Component, Path, PathBuf},
    sync::LazyLock,
};
use worldbase_exec::sandbox;

const MAX_FILE: usize = 1024 * 1024;
const MAX_INPUT: usize = 128 * 1024;
const MAX_LOSS: usize = 64 * 1024;
static KEY: LazyLock<RandomState> = LazyLock::new(RandomState::new);

fn action(tool: &str) -> Option<(&str, &str)> {
    if tool == "local_write_file" {
        return Some(("write", "local"));
    }
    match tool.split_once('_')? {
        pair @ (
            "write" | "edit" | "patch" | "delete",
            "file" | "project_file" | "workspace_file",
        ) => Some(pair),
        _ => None,
    }
}

pub(super) fn supports(tool: &str) -> bool {
    action(tool).is_some()
}

// A user-selected project can contain source code. Outside that scope only
// consider document destinations and ordinary, non-executable formats.
fn external_root(path: &Path) -> Option<PathBuf> {
    let mut bases = vec![std::env::temp_dir()];
    #[cfg(unix)]
    bases.push("/tmp".into());
    if let Some(home) = std::env::home_dir() {
        for dir in ["Desktop", "Documents", "Downloads"] {
            let base = home.join(dir);
            if !base.is_symlink() {
                bases.push(base);
            }
        }
    }
    bases.into_iter().find_map(|base| {
        let canonical = base.canonicalize().ok()?;
        [base, canonical].into_iter().find(|p| path.starts_with(p))
    })
}

fn sensitive(text: &str) -> bool {
    static SECRET: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r#"(?i)(?:password|passwd|secret|token|api[_-]?key|authorization|cookie|密钥|密码|口令)["']?\s*[:=]"#,
            r"|\bbearer\s+\S+|-----BEGIN [^-]*PRIVATE KEY-----|https?://[^/\s]+:[^/\s]+@",
            r"|\b(?:sk-|gh[pousr]_|github_pat_|AKIA)[a-z0-9_-]{12,}",
        )).expect("sensitive document evidence")
    });
    text.contains('\0') || SECRET.is_match(text)
}

fn identity(meta: &Metadata, stamp: &mut impl Hasher) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        (meta.dev(), meta.ino(), meta.mode()).hash(stamp);
    }
    meta.created().ok().hash(stamp);
}

#[cfg(windows)]
fn check_file_identity(file: &std::fs::File, stamp: &mut impl Hasher) -> Option<()> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
    };
    let mut info = std::mem::MaybeUninit::<BY_HANDLE_FILE_INFORMATION>::uninit();
    // SAFETY: Keep the verified handle open. Read the output only on success.
    let info = unsafe {
        if GetFileInformationByHandle(file.as_raw_handle() as _, info.as_mut_ptr()) == 0 {
            return None;
        }
        info.assume_init()
    };
    if info.nNumberOfLinks != 1 {
        return None;
    }
    (
        info.dwVolumeSerialNumber,
        info.nFileIndexHigh,
        info.nFileIndexLow,
    )
        .hash(stamp);
    Some(())
}

// Walk from the trusted root instead of canonicalizing the final path first.
// A dangling link must not look like a new file. Record each existing parent
// so a renamed or newly created directory invalidates a pending decision.
fn inspect(
    root: &Path,
    relative: &Path,
    stamp: &mut impl Hasher,
) -> Option<(PathBuf, Option<String>)> {
    static PRIVATE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r"(?i)password|passwd|secret|credential|token|api[_-]?key|private[_ -]?key|",
            r"authorization|cookie|authorized_keys|known_hosts|密钥|私钥|密码|口令|",
            r"id_(?:rsa|ed25519|ecdsa)|\.(?:env|pem|p12|pfx|key|kdbx)\b|",
            r"(?:^|[/\\])(?:agents(?:\.override)?|claude|skill|gemini|copilot-instructions)\.md$",
        ))
        .expect("protected document path")
    });
    let mut path = root.canonicalize().ok()?;
    if !path.is_dir()
        || path.parent().is_none()
        || path.to_str()?.chars().any(char::is_control)
        || path
            .components()
            .any(|p| p.as_os_str().eq_ignore_ascii_case(".git"))
        || sandbox::sensitive_path(&path)
        || PRIVATE.is_match(relative.to_str()?)
    {
        return None;
    }
    let root_meta = path.metadata().ok()?;
    identity(&root_meta, stamp);
    let mut parts = relative.components().peekable();
    while let Some(part) = parts.next() {
        if part == Component::CurDir {
            continue;
        }
        let Component::Normal(name) = part else {
            return None;
        };
        let name = name.to_str()?;
        if name.trim() != name
            || name.starts_with('.')
            || name.ends_with('.')
            || name.contains([':', '\\', '*', '?', '~'])
            || name.chars().any(char::is_control)
        {
            return None;
        }
        path.push(name);
        if sandbox::sensitive_path(&path) {
            return None;
        }
        let meta = match path.symlink_metadata() {
            Ok(meta) => meta,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(_) => return None,
        };
        if meta.is_symlink() || path.canonicalize().ok()? != path {
            return None;
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            if meta.dev() != root_meta.dev() {
                return None;
            }
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
            if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
                return None;
            }
        }
        identity(&meta, stamp);
        if parts.peek().is_some() {
            if !meta.is_dir() {
                return None;
            }
            continue;
        }
        if !meta.is_file() || meta.permissions().readonly() || meta.len() > MAX_FILE as u64 {
            return None;
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            if meta.nlink() != 1 || meta.mode() & 0o111 != 0 {
                return None;
            }
            (meta.ctime(), meta.ctime_nsec()).hash(stamp);
        }
        meta.modified().ok()?.hash(stamp);
        let mut text = String::new();
        let file = sandbox::open_authorized_file(&path).ok()?;
        #[cfg(windows)]
        check_file_identity(&file, stamp)?;
        file.take(MAX_FILE as u64 + 1)
            .read_to_string(&mut text)
            .ok()?;
        if text.len() != meta.len() as usize || sensitive(&text) {
            return None;
        }
        text.hash(stamp);
        return Some((path, Some(text)));
    }
    (path != root && !path.try_exists().ok()?).then_some((path, None))
}

fn only(args: &Value, keys: &[&str]) -> bool {
    args.as_object()
        .is_some_and(|obj| obj.keys().all(|k| keys.contains(&k.as_str())))
}

/// A literal shell removal must pass the same small, ordinary text file
/// checks as a direct file deletion, including the contents of the target.
#[cfg(unix)]
pub(super) fn deletion_stamp(root: &Path, relative: &Path) -> Option<u64> {
    let mut stamp = KEY.build_hasher();
    let (_, original) = inspect(root, relative, &mut stamp)?;
    (original?.len() <= MAX_LOSS).then(|| stamp.finish())
}

fn changes(
    verb: &str,
    scope: &str,
    args: &Value,
    old: Option<&str>,
    ext: &str,
) -> Option<(&'static str, usize)> {
    let mut keys = vec![if scope == "file" { "path" } else { "file_path" }];
    if scope == "project_file" {
        keys.push("project_id");
    }
    let change = match verb {
        "write" => {
            if scope == "workspace_file" {
                keys.push("create_only");
                if args
                    .get("create_only")
                    .is_some_and(|v| !v.is_boolean() || (v == true && old.is_some()))
                {
                    return None;
                }
            }
            if scope == "local" {
                keys.push("office_data");
            }
            if let Some(data) = args.get("office_data").filter(|v| !v.is_null()) {
                let items = match ext {
                    "docx" => "paragraphs",
                    "xlsx" => "sheets",
                    "pptx" => "slides",
                    _ => return None,
                };
                if old.is_some()
                    || args.get("content").is_some()
                    || data[items].as_array()?.is_empty()
                    || data["type"].as_str()? != ext
                {
                    return None;
                }
                ("create", 1)
            } else {
                keys.push("content");
                let content = args["content"].as_str()?;
                if sensitive(content)
                    || matches!(ext, "docx" | "xlsx" | "pptx")
                    || old.is_some_and(|s| {
                        s.len() > MAX_LOSS || (!s.is_empty() && content.trim().is_empty())
                    })
                {
                    return None;
                }
                (if old.is_some() { "overwrite" } else { "create" }, 1)
            }
        }
        "edit" => {
            keys.extend(["old_string", "new_string", "replace_all"]);
            if scope == "workspace_file" {
                keys.push("symbol");
                if let Some(symbol) = args.get("symbol") {
                    if symbol.as_str()?.trim().is_empty() || args["replace_all"] == true {
                        return None;
                    }
                }
            }
            let (from, to) = (args["old_string"].as_str()?, args["new_string"].as_str()?);
            if from.is_empty()
                || from == to
                || sensitive(to)
                || args.get("replace_all").is_some_and(|v| !v.is_boolean())
            {
                return None;
            }
            let count = old?.matches(from).count();
            if count == 0
                || (count > 1 && args["replace_all"] != true)
                || count > 128
                || count * to.len() > MAX_INPUT
                || count * from.len() > MAX_LOSS
                || (to.trim().is_empty() && count * from.len() == old?.len())
            {
                return None;
            }
            ("edit", count)
        }
        "patch" => {
            keys.push("patches");
            let patches = args["patches"].as_array()?;
            if !(1..=128).contains(&patches.len()) {
                return None;
            }
            let mut removed = 0;
            let mut ranges = Vec::new();
            let original = old?;
            let body = original.strip_prefix('\u{feff}').unwrap_or(original);
            let mut lines = body.split_inclusive('\n').peekable();
            for p in patches {
                if !only(p, &["start_line", "end_line", "expected_line", "content"])
                    || p.get("expected_line").is_some_and(|v| !v.is_string())
                    || sensitive(p["content"].as_str()?)
                {
                    return None;
                }
                let at = usize::try_from(p["start_line"].as_u64()?)
                    .ok()?
                    .checked_sub(1)?;
                let end = usize::try_from(p["end_line"].as_u64()?).ok()?;
                ranges.push((at, end, p["expected_line"].as_str()));
            }
            ranges.sort_unstable();
            let mut cursor = 0;
            for (at, end, anchor) in ranges {
                if at < cursor || end < at {
                    return None;
                }
                for _ in cursor..at {
                    lines.next()?;
                }
                if let Some(expected) = anchor {
                    if lines.peek()?.lines().next().unwrap_or("") != expected {
                        return None;
                    }
                }
                for _ in at..end {
                    removed += lines.next()?.len();
                }
                if removed > MAX_LOSS {
                    return None;
                }
                cursor = end;
            }
            if removed == body.len()
                && patches
                    .iter()
                    .all(|p| p["content"].as_str().is_some_and(|s| s.trim().is_empty()))
            {
                return None;
            }
            ("patch", patches.len())
        }
        "delete" if old?.len() <= MAX_LOSS => ("delete", 1),
        _ => return None,
    };
    only(args, &keys).then_some(change)
}

pub(super) fn proposal(tool: &str, args: &Value, root: Option<&Path>) -> Option<Value> {
    let (verb, scope) = action(tool)?;
    let raw = args[if scope == "file" { "path" } else { "file_path" }].as_str()?;
    if raw.is_empty()
        || raw.trim() != raw
        || raw.len() > 4096
        || raw.ends_with(['/', '\\'])
        || raw.chars().any(char::is_control)
    {
        return None;
    }
    let input = if scope == "workspace_file" {
        worldbase_tools::compat_tools::normalize_workspace_path(raw)
    } else {
        raw.to_string()
    };
    let path = Path::new(&input);
    if scope == "project_file"
        && (path.is_absolute()
            || args["project_id"].as_str()?.trim() != root?.file_name()?.to_str()?)
    {
        return None;
    }
    if scope == "local" && !path.is_absolute() {
        return None;
    }
    let external = scope == "local" && root.is_none_or(|r| !path.starts_with(r));
    let base = if external {
        external_root(path)?
    } else {
        let root = root?;
        if !root.is_absolute() || root.is_symlink() {
            return None;
        }
        root.to_owned()
    };
    let relative = if path.is_absolute() {
        path.strip_prefix(&base).ok()?
    } else {
        path
    };
    let ext = relative
        .extension()
        .unwrap_or_default()
        .to_str()?
        .to_ascii_lowercase();
    let document = matches!(
        ext.as_str(),
        "txt" | "md" | "markdown" | "csv" | "tsv" | "log" | "rst"
    );
    let office = scope == "local" && matches!(ext.as_str(), "docx" | "xlsx" | "pptx");
    let workspace_text = !external
        && (matches!(ext.as_str(), "" | "tmp" | "patch" | "diff")
            || worldbase_tools::is_coding_file_path(relative.to_str()?));
    if !document && !office && !workspace_text {
        return None;
    }
    // A keyed, process-local stamp ties the second check to both the original
    // payload and the disk snapshot without exporting reusable file digests.
    let mut stamp = KEY.build_hasher();
    let mut buf = vec![0u8; MAX_INPUT];
    let mut remaining = buf.as_mut_slice();
    serde_json::to_writer(&mut remaining, args).ok()?;
    let size = MAX_INPUT - remaining.len();
    let bytes = &buf[..size];
    if sensitive(std::str::from_utf8(bytes).ok()?) {
        return None;
    }
    bytes.hash(&mut stamp);
    let (target, original) = inspect(&base, relative, &mut stamp)?;
    let previous = original.as_ref().map_or(0, String::len);
    if external && previous > MAX_LOSS {
        return None;
    }
    let (operation, count) = changes(verb, scope, args, original.as_deref(), &ext)?;
    Some(json!({
        "fileOperation":operation, "filePath":target, "external":external,
        "workspaceRoot":if external {None} else {root},
        "exists":original.is_some(), "previousBytes":previous, "inputBytes":size,
        "changes":count, "fingerprint":format!("{:016x}",stamp.finish())
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn single_file_changes_use_the_executors_path_and_do_not_export_contents() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let file = root.join("report.md");
        for kind in ["file", "project_file", "workspace_file"] {
            let mut base = match kind {
                "file" => json!({"path": "report.md"}),
                "project_file" => {
                    json!({"file_path":"report.md","project_id":root.file_name().unwrap().to_str().unwrap()})
                }
                _ => json!({"file_path":file}),
            };
            let write = format!("write_{kind}");
            base["content"] = json!("new-private-body");
            assert_eq!(
                proposal(&write, &base, Some(&root)).unwrap()["fileOperation"],
                "create"
            );
            fs::write(&file, "old-private-body\n").unwrap();
            for (verb, change, expected) in [
                ("write", json!({"content":"new-private-body"}), "overwrite"),
                (
                    "edit",
                    json!({"old_string":"old-private-body","new_string":"new-private-body"}),
                    "edit",
                ),
                (
                    "patch",
                    json!({"patches":[{"start_line":1,"end_line":1,"content":"new-private-body"}]}),
                    "patch",
                ),
                ("delete", json!({}), "delete"),
            ] {
                let tool = format!("{verb}_{kind}");
                assert!(supports(&tool));
                let mut args = base.clone();
                args.as_object_mut().unwrap().remove("content");
                args.as_object_mut()
                    .unwrap()
                    .extend(change.as_object().unwrap().clone());
                let review = proposal(&tool, &args, Some(&root)).unwrap();
                assert_eq!(review["fileOperation"], expected);
                assert_eq!(review["filePath"], json!(file));
                assert_eq!(review["external"], false);
                assert!(!review.to_string().contains("private-body"));
                assert_eq!(proposal(&tool, &args, Some(&root)), Some(review));
                assert!(proposal(&tool, &args, None).is_none());
            }
            fs::remove_file(&file).unwrap();
        }
        assert!(!supports("delete_project"));
        assert!(!supports("local_read_file"));
    }

    #[test]
    fn external_documents_have_a_distinct_scope_and_changes_invalidate_evidence() {
        let tmp = tempfile::Builder::new()
            .prefix("wb-review-")
            .tempdir()
            .unwrap();
        let dir = tmp.path().canonicalize().unwrap();
        let doc = dir.join("报告.txt");
        let tool = "local_write_file";
        assert!(supports(tool));
        let args = json!({"file_path":doc,"content":"replacement"});
        let create = proposal(tool, &args, None).unwrap();
        assert_eq!(create["external"], true);
        assert_eq!(create["fileOperation"], "create");
        assert_eq!(
            proposal(tool, &args, Some(&dir.join("unrelated"))),
            Some(create)
        );
        fs::write(&doc, "first").unwrap();
        let before = proposal(tool, &args, None).unwrap();
        assert_eq!(before["fileOperation"], "overwrite");
        assert!(!before.to_string().contains("replacement"));
        fs::write(&doc, "other").unwrap();
        assert_ne!(proposal(tool, &args, None), Some(before));
        let office = json!({"file_path":dir.join("new.docx"),
            "office_data":{"type":"docx","paragraphs":[{"text":"private-body"}]}});
        let evidence = proposal(tool, &office, None).unwrap();
        assert!(!evidence.to_string().contains("private-body"));
        fs::write(dir.join("new.docx"), "existing").unwrap();
        assert!(proposal(tool, &office, None).is_none());
        for file in [
            "program.sh",
            "old.pdf",
            ".config/settings.txt",
            "credential.txt",
            "secrets/id_ed25519.txt",
            "id_rsa.txt",
            "key.pem.md",
            "AGENTS.md",
            "work/SKILL.md",
        ] {
            assert!(proposal(
                tool,
                &json!({"file_path":dir.join(file),"content":"body"}),
                None
            )
            .is_none());
        }
    }

    #[test]
    fn malformed_sensitive_binary_oversize_and_multi_target_changes_need_a_person() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let target = root.join("old.txt");
        fs::write(&target, "first\nnext\n").unwrap();
        fs::create_dir(root.join("directory.txt")).unwrap();
        fs::write(root.join("binary.txt"), b"a\0b").unwrap();
        fs::write(root.join("large.txt"), vec![b'x'; MAX_LOSS + 1]).unwrap();
        fs::write(root.join("private.txt"), "password=sample").unwrap();
        for path in [
            "missing.txt",
            "directory.txt",
            "binary.txt",
            "large.txt",
            "private.txt",
            ".git/file.txt",
            "../old.txt",
            "a/../old.txt",
            "key.pem",
            "./.env",
        ] {
            assert!(
                proposal(
                    "delete_workspace_file",
                    &json!({"file_path":path}),
                    Some(&root)
                )
                .is_none(),
                "{path}"
            );
        }
        for (tool, args) in [
            (
                "delete_workspace_file",
                json!({"file_path":"old.txt","recursive":true}),
            ),
            (
                "write_workspace_file",
                json!({"file_path":"old.txt","content":"x","create_only":true}),
            ),
            (
                "write_file",
                json!({"path":"new.txt","content":"x".repeat(MAX_INPUT)}),
            ),
            (
                "write_file",
                json!({"path":"new.txt","content":"secret=hidden"}),
            ),
            (
                "write_project_file",
                json!({"project_id":"different","file_path":"new.txt","content":"x"}),
            ),
            (
                "edit_file",
                json!({"path":"old.txt","old_string":"","new_string":"x"}),
            ),
            (
                "patch_file",
                json!({"path":"old.txt","patches":[{"start_line":0,"end_line":1,"content":"a"}]}),
            ),
            (
                "patch_file",
                json!({"path":"old.txt","patches":[{"start_line":2,"end_line":2,"content":"a","expected_line":"stale"}]}),
            ),
        ] {
            assert!(proposal(tool, &args, Some(&root)).is_none(), "{tool}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn links_and_parent_replacement_do_not_retain_approval() {
        use std::os::unix::fs::symlink;
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let dir = root.join("docs");
        fs::create_dir(&dir).unwrap();
        let args = json!({"path":"docs/new.txt","content":"write"});
        let first = proposal("write_file", &args, Some(&root)).unwrap();
        fs::rename(&dir, root.join("old")).unwrap();
        fs::create_dir(&dir).unwrap();
        assert_ne!(proposal("write_file", &args, Some(&root)), Some(first));
        symlink(dir.join("missing.txt"), dir.join("new.txt")).unwrap();
        assert!(proposal("write_file", &args, Some(&root)).is_none());
        let source = root.join("source.txt");
        fs::write(&source, "text").unwrap();
        fs::hard_link(&source, root.join("hard.txt")).unwrap();
        symlink(&source, root.join("link.txt")).unwrap();
        symlink(&root, root.join("alias")).unwrap();
        for path in ["source.txt", "hard.txt", "link.txt", "alias/source.txt"] {
            assert!(proposal("delete_file", &json!({"path":path}), Some(&root)).is_none());
        }
    }
}
