//! Disposable, write-isolated inputs for repository-controlled verification.
//! Never hardlink inputs or automatically import generated files.
use super::*;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use tokio_util::sync::CancellationToken;

const MAX_ENTRIES: usize = 250_000;
const MAX_BYTES: u64 = 4 * 1024 * 1024 * 1024;

pub async fn verification_copy(
    root: &Path,
    abort: Option<CancellationToken>,
) -> Result<tempfile::TempDir> {
    let root = validate_root(root)?;
    let source = root.clone();
    let copy =
        tokio::task::spawn_blocking(move || copy_tree(&root, abort.unwrap_or_default())).await??;
    cache::register_copy(source, copy.path().canonicalize()?);
    Ok(copy)
}

pub(super) fn open_source(path: &Path) -> Result<File> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let file = options.open(path)?;
    let metadata = file.metadata()?;
    ensure!(
        metadata.is_file(),
        "verification input is not a regular file"
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let current = fs::symlink_metadata(path)?;
        ensure!(
            current.dev() == metadata.dev()
                && current.ino() == metadata.ino()
                && path.canonicalize()? == path,
            "verification input changed during copy"
        );
    }
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        #[link(name = "kernel32")]
        extern "system" {
            fn GetFinalPathNameByHandleW(
                file: *mut std::ffi::c_void,
                path: *mut u16,
                len: u32,
                flags: u32,
            ) -> u32;
        }
        let mut buf = vec![0u16; 32768];
        // SAFETY: file is open and the buffer holds len writable wide characters.
        let n = unsafe {
            GetFinalPathNameByHandleW(file.as_raw_handle(), buf.as_mut_ptr(), buf.len() as u32, 0)
        } as usize;
        ensure!(
            n > 0 && n < buf.len() && Path::new(&String::from_utf16(&buf[..n])?) == path,
            "verification input changed during copy"
        );
    }
    Ok(file)
}

fn copy_tree(root: &Path, abort: CancellationToken) -> Result<tempfile::TempDir> {
    let scratch = cache::private_dir("wb-verify-")?;
    let dest = scratch.path().canonicalize()?;
    ensure!(
        !dest.starts_with(root),
        "verification directory overlaps source"
    );
    let mut entries = 0;
    let mut remaining = MAX_BYTES;
    let mut stack = vec![root.to_owned()];
    let mut buffer = vec![0u8; 128 * 1024];
    while let Some(dir) = stack.pop() {
        ensure!(dir.canonicalize()? == dir, "verification directory changed");
        for entry in fs::read_dir(dir)? {
            ensure!(!abort.is_cancelled(), "verification cancelled");
            entries += 1;
            ensure!(
                entries <= MAX_ENTRIES,
                "verification snapshot exceeds file limit"
            );
            let entry = entry?;
            let path = entry.path();
            let rel = path.strip_prefix(root)?;
            let ty = entry.file_type()?;
            let template = ty.is_file() && entry.file_name() == ".env.example";
            if (!template && sensitive_path(rel)) || entry.file_name().eq_ignore_ascii_case(".git")
            {
                continue;
            }
            let out = dest.join(rel);
            if ty.is_symlink() {
                // Keep relative package links only when their resolved targets
                // are included in the same snapshot. No absolute host links.
                #[cfg(unix)]
                if let Ok(target) = path.canonicalize() {
                    if let Ok(relative) = target.strip_prefix(root) {
                        if !sensitive_path(relative)
                            && !relative.components().any(|p| p.as_os_str() == ".git")
                        {
                            std::os::unix::fs::symlink(dest.join(relative), out)?;
                        }
                    }
                }
            } else if ty.is_dir() {
                if matches!(
                    entry.file_name().to_str(),
                    Some("target" | ".gradle" | ".next" | "__pycache__" | ".dart_tool" | ".cache")
                ) {
                    continue;
                }
                fs::create_dir(&out)?;
                stack.push(path);
            } else if ty.is_file() {
                let mut input = open_source(&path)?;
                let mut output = File::create_new(&out)?;
                loop {
                    ensure!(!abort.is_cancelled(), "verification cancelled");
                    let n = input.read(&mut buffer)?;
                    if n == 0 {
                        break;
                    }
                    remaining = remaining
                        .checked_sub(n as u64)
                        .context("verification snapshot exceeds byte limit")?;
                    output.write_all(&buffer[..n])?;
                }
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    if input.metadata()?.permissions().mode() & 0o111 != 0 {
                        output.set_permissions(fs::Permissions::from_mode(0o700))?;
                    }
                }
            }
        }
    }
    Ok(scratch)
}

#[cfg(test)]
#[tokio::test]
async fn copy_filters_secrets_and_cannot_write_back() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("work");
    fs::create_dir(&root).unwrap();
    fs::write(root.join("app.js"), "before").unwrap();
    fs::write(root.join(".env"), "test").unwrap();
    fs::write(dir.path().join("outside"), "test").unwrap();
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink("../outside", root.join("out")).unwrap();
        std::os::unix::fs::symlink(".env", root.join("secret")).unwrap();
        std::os::unix::fs::symlink("app.js", root.join("in")).unwrap();
    }
    let snapshot = verification_copy(&root, None).await.unwrap();
    let copy = snapshot.path().to_owned();
    for name in [".env", "secret", "out"] {
        assert!(!copy.join(name).is_symlink() && !copy.join(name).exists());
    }
    fs::write(copy.join("app.js"), "after").unwrap();
    #[cfg(unix)]
    assert_eq!(fs::read_to_string(copy.join("in")).unwrap(), "after");
    drop(snapshot);
    assert!(!copy.exists());
    assert_eq!(fs::read_to_string(root.join("app.js")).unwrap(), "before");
    let cancel = CancellationToken::new();
    cancel.cancel();
    assert!(verification_copy(&root, Some(cancel)).await.is_err());
}
