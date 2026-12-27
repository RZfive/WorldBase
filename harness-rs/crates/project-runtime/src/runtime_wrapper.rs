//! Publish complete launchers. Shells can exit successfully after reading
//! an empty script, so even an identical in-place rewrite is unsafe.
use anyhow::{Context, Result};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::Path;

#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;

fn matches_script(path: &Path, body: &[u8]) -> bool {
    let Ok(info) = fs::symlink_metadata(path) else {
        return false;
    };
    if !info.is_file() || info.len() != body.len() as u64 {
        return false;
    }
    #[cfg(unix)]
    if info.permissions().mode() & 0o7777 != 0o755 {
        return false;
    }
    fs::read(path).is_ok_and(|bytes| bytes == body)
}

pub(super) fn publish(path: &Path, body: &str) -> Result<()> {
    let bytes = body.as_bytes();
    if matches_script(path, bytes) {
        return Ok(());
    }

    // Use the same directory (and filesystem) for the rename. A unique
    // staging file also protects two different processes on first use.
    let stage = path.with_file_name(format!(".wrapper-{}.tmp", uuid::Uuid::new_v4()));
    let mut file = OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(&stage)
        .with_context(|| format!("create runtime wrapper {}", stage.display()))?;
    let written = (|| -> std::io::Result<()> {
        file.write_all(bytes)?;
        #[cfg(unix)]
        file.set_permissions(fs::Permissions::from_mode(0o755))?;
        Ok(())
    })();
    // Windows needs the staging handle closed before replacement.
    drop(file);
    if let Err(error) = written.and_then(|()| fs::rename(&stage, path)) {
        let _ = fs::remove_file(&stage);
        // Another launcher may just have won the race and opened the
        // destination, preventing replacement on Windows.
        if !matches_script(path, bytes) {
            return Err(error)
                .with_context(|| format!("publish runtime wrapper {}", path.display()));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn replacement_preserves_the_previous_readers_file() {
        let dir = tempfile::tempdir().unwrap();
        let script = dir.path().join("node");
        let opened = dir.path().join("earlier");
        fs::write(&script, "old").unwrap();
        fs::hard_link(&script, &opened).unwrap();
        publish(&script, "new").unwrap();
        assert_eq!(fs::read(&opened).unwrap(), b"old");
        assert!(matches_script(&script, b"new"));
    }

    #[cfg(unix)]
    #[test]
    fn correct_script_is_reused_and_missing_execute_bit_is_repaired() {
        use std::os::unix::fs::MetadataExt;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("npm");
        publish(&path, "run").unwrap();
        let first = fs::metadata(&path).unwrap().ino();
        publish(&path, "run").unwrap();
        assert_eq!(fs::metadata(&path).unwrap().ino(), first);
        fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
        publish(&path, "run").unwrap();
        assert!(matches_script(&path, b"run"));
    }

    #[cfg(unix)]
    #[test]
    fn replaces_a_symlink_without_rewriting_its_target() {
        let dir = tempfile::tempdir().unwrap();
        let other = dir.path().join("unrelated");
        let path = dir.path().join("pnpm");
        fs::write(&other, "old").unwrap();
        std::os::unix::fs::symlink(&other, &path).unwrap();
        publish(&path, "new").unwrap();
        assert!(matches_script(&path, b"new"));
        assert_eq!(fs::read(&other).unwrap(), b"old");
    }

    #[test]
    fn failed_publication_leaves_no_staging_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("node");
        fs::create_dir(&path).unwrap();
        assert!(publish(&path, "run").is_err());
        assert!(path.is_dir());
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn concurrent_launches_always_see_the_whole_script() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("npx");
        let script = "#!/bin/sh\nexec node \"$@\"\n";
        let start = std::sync::Barrier::new(8);
        std::thread::scope(|scope| {
            for _ in 0..8 {
                scope.spawn(|| {
                    start.wait();
                    for _ in 0..100 {
                        publish(&path, script).unwrap();
                        assert!(matches_script(&path, script.as_bytes()));
                    }
                });
            }
        });
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }
}
