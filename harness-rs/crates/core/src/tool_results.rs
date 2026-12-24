//! Local tool previews and lifecycle maintenance for persisted tool results.

use base64::Engine;
use image::ImageFormat;
use std::ffi::OsStr;
use std::fs;
use std::io::{self, Write};
use std::path::Path;
use std::time::{Duration, SystemTime};

/// Matches Electron's default retention period for persisted tool results.
pub const DEFAULT_TOOL_RESULT_MAX_AGE: Duration = Duration::from_secs(24 * 60 * 60);

const MAX_PREVIEW_BYTES: usize = 10 * 1024 * 1024;
const MAX_PREVIEW_PIXELS: u64 = 32_000_000;

/// Keep the original bytes for zooming. Only the generated ID crosses the
/// event bus. A malformed image or unavailable cache must not fail the tool.
pub(crate) async fn persist_image_preview(storage_dir: &Path, url: &str) -> Option<String> {
    let (header, data) = url.split_once(',')?;
    if header.len() > 32 || data.len() > MAX_PREVIEW_BYTES.div_ceil(3) * 4 {
        return None;
    }
    let (format, ext) = match header.to_ascii_lowercase().as_str() {
        "data:image/png;base64" => (ImageFormat::Png, "png"),
        "data:image/jpeg;base64" | "data:image/jpg;base64" => (ImageFormat::Jpeg, "jpg"),
        "data:image/gif;base64" => (ImageFormat::Gif, "gif"),
        "data:image/webp;base64" => (ImageFormat::WebP, "webp"),
        _ => return None,
    };
    let dir = storage_dir.to_owned();
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data)
        .ok()?;
    if bytes.len() > MAX_PREVIEW_BYTES || image::guess_format(&bytes).ok()? != format {
        return None;
    }
    tokio::task::spawn_blocking(move || {
        let (w, h) = image::io::Reader::with_format(io::Cursor::new(&bytes), format)
            .into_dimensions()
            .ok()?;
        if w == 0 || h == 0 || u64::from(w) * u64::from(h) > MAX_PREVIEW_PIXELS {
            return None;
        }
        fs::create_dir_all(&dir).ok()?;
        if !fs::symlink_metadata(&dir).ok()?.is_dir() {
            return None;
        }
        let id = format!("{}.{ext}", uuid::Uuid::new_v4());
        let path = dir.join(format!("preview_{id}"));
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&path).ok()?;
        if file.write_all(&bytes).is_err() {
            drop(file);
            let _ = fs::remove_file(path);
            return None;
        }
        Some(id)
    })
    .await
    .ok()?
}

/// Remove harness-owned tool-result files whose modification time is older
/// than 24 hours.
///
/// This is intentionally an explicit, one-shot operation so the application
/// can run it once during startup without putting directory scans on every
/// tool call.
pub fn cleanup_expired_tool_results(storage_dir: &Path) -> io::Result<usize> {
    cleanup_tool_results_older_than(storage_dir, DEFAULT_TOOL_RESULT_MAX_AGE)
}

/// Remove harness-owned tool-result files older than `max_age`.
///
/// The cleanup is non-recursive and refuses a symlink as the storage root.
/// Entries that are directories, symlinks, or do not match the filename
/// emitted by the harness are retained.
pub fn cleanup_tool_results_older_than(storage_dir: &Path, max_age: Duration) -> io::Result<usize> {
    let root_metadata = match fs::symlink_metadata(storage_dir) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(0),
        Err(error) => return Err(error),
    };

    if root_metadata.file_type().is_symlink() {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "refusing to clean a symlinked tool-result directory",
        ));
    }
    if !root_metadata.is_dir() {
        return Ok(0);
    }

    let now = SystemTime::now();
    let mut removed = 0;
    for entry in fs::read_dir(storage_dir)? {
        let Ok(entry) = entry else {
            continue;
        };
        if !is_managed_tool_result_filename(&entry.file_name()) {
            continue;
        }

        // symlink_metadata avoids following a link even if an entry changes
        // between read_dir and this check. remove_file also unlinks rather
        // than traversing a symlink if it changes after the check.
        let Ok(metadata) = fs::symlink_metadata(entry.path()) else {
            continue;
        };
        if !metadata.file_type().is_file() {
            continue;
        }
        let Ok(modified) = metadata.modified() else {
            continue;
        };
        let Ok(age) = now.duration_since(modified) else {
            continue;
        };
        if age <= max_age {
            continue;
        }

        match fs::remove_file(entry.path()) {
            Ok(()) => removed += 1,
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(_) => {}
        }
    }

    Ok(removed)
}

/// Own only `preview_<v4-uuid>.<image-extension>` and
/// `<safe-tool>_<safe-call-id>_<v4-uuid>.txt`. Both safe components contain
/// one to 48 ASCII filename characters.
fn is_managed_tool_result_filename(filename: &OsStr) -> bool {
    let Some(filename) = filename.to_str() else {
        return false;
    };
    if let Some((uuid, "png" | "jpg" | "gif" | "webp")) = filename
        .strip_prefix("preview_")
        .and_then(|id| id.rsplit_once('.'))
    {
        return is_canonical_v4_uuid(uuid);
    }
    let Some(stem) = filename.strip_suffix(".txt") else {
        return false;
    };
    let Some((components, uuid)) = stem.rsplit_once('_') else {
        return false;
    };

    is_canonical_v4_uuid(uuid) && has_two_safe_components(components)
}

fn has_two_safe_components(value: &str) -> bool {
    if value.len() > 48 * 2 + 1
        || !value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    {
        return false;
    }

    value.match_indices('_').any(|(separator, _)| {
        let left_len = separator;
        let right_len = value.len().saturating_sub(separator + 1);
        (1..=48).contains(&left_len) && (1..=48).contains(&right_len)
    })
}

fn is_canonical_v4_uuid(value: &str) -> bool {
    if value.len() != 36 {
        return false;
    }

    let bytes = value.as_bytes();
    for (index, byte) in bytes.iter().copied().enumerate() {
        if matches!(index, 8 | 13 | 18 | 23) {
            if byte != b'-' {
                return false;
            }
        } else if !byte.is_ascii_digit() && !(b'a'..=b'f').contains(&byte) {
            return false;
        }
    }

    bytes[14] == b'4' && matches!(bytes[19], b'8' | b'9' | b'a' | b'b')
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs::{File, FileTimes};

    const OLD_UUID: &str = "550e8400-e29b-41d4-a716-446655440000";
    const FRESH_UUID: &str = "6ba7b810-9dad-41d1-80b4-00c04fd430c8";
    const DIRECTORY_UUID: &str = "123e4567-e89b-42d3-a456-426614174000";

    fn test_dir() -> std::path::PathBuf {
        std::env::temp_dir().join(format!(
            "worldbase-tool-result-cleanup-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(SystemTime::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ))
    }

    fn write_with_modified(path: &Path, content: &str, modified: SystemTime) {
        fs::write(path, content).unwrap();
        File::options()
            .write(true)
            .open(path)
            .unwrap()
            .set_times(FileTimes::new().set_modified(modified))
            .unwrap();
    }

    #[tokio::test]
    async fn image_previews_keep_original_bytes_under_private_generated_names() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path().join("tool-results");
        for (format, mime, ext) in [
            (ImageFormat::Png, "png", "png"),
            (ImageFormat::Jpeg, "jpeg", "jpg"),
            (ImageFormat::Gif, "gif", "gif"),
            (ImageFormat::WebP, "webp", "webp"),
        ] {
            let mut bytes = Vec::new();
            image::DynamicImage::new_rgb8(2, 1)
                .write_to(&mut io::Cursor::new(&mut bytes), format)
                .unwrap();
            let encoded = base64::engine::general_purpose::STANDARD.encode(&bytes);
            let url = format!("DATA:IMAGE/{mime};BASE64,{encoded}");
            let id = persist_image_preview(&dir, &url).await.unwrap();
            assert!(is_canonical_v4_uuid(
                id.strip_suffix(&format!(".{ext}")).unwrap()
            ));
            let path = dir.join(format!("preview_{id}"));
            assert!(is_managed_tool_result_filename(path.file_name().unwrap()));
            assert_eq!(fs::read(&path).unwrap(), bytes);
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                assert_eq!(path.metadata().unwrap().permissions().mode() & 0o777, 0o600);
            }
        }
    }

    #[tokio::test]
    async fn image_previews_reject_spoofed_invalid_and_oversized_data() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path().join("tool-results");
        for value in [
            "https://example.test/image.png",
            "data:image/svg+xml;base64,PHN2Zz4=",
            "data:image/png;base64,not-an-image",
            "data:image/png;base64,/9j/AA==",
            "data:image/png;base64,iVBORw0KGgo=",
            &format!(
                "data:image/png;base64,{}",
                "A".repeat(MAX_PREVIEW_BYTES.div_ceil(3) * 4 + 1)
            ),
        ] {
            assert!(persist_image_preview(&dir, value).await.is_none());
        }
        assert!(!dir.exists());
    }

    #[test]
    fn removes_only_expired_managed_files() {
        let dir = test_dir();
        fs::create_dir_all(&dir).unwrap();
        let old_time = SystemTime::now() - Duration::from_secs(25 * 60 * 60);

        let old_managed = dir.join(format!("read_file_call_1_{OLD_UUID}.txt"));
        let fresh_managed = dir.join(format!("run_command_call_2_{FRESH_UUID}.txt"));
        let old_preview = dir.join(format!("preview_{OLD_UUID}.png"));
        let fresh_preview = dir.join(format!("preview_{FRESH_UUID}.jpg"));
        let unrelated_preview = dir.join("preview_notes.png");
        let unrelated = dir.join("notes.txt");
        let managed_directory = dir.join(format!("read_file_call_3_{DIRECTORY_UUID}.txt"));
        let nested_managed = dir
            .join("unrelated-directory")
            .join(format!("read_file_call_4_{DIRECTORY_UUID}.txt"));

        write_with_modified(&old_managed, "old", old_time);
        write_with_modified(&old_preview, "old", old_time);
        write_with_modified(&unrelated_preview, "keep", old_time);
        fs::write(&fresh_preview, "fresh").unwrap();
        fs::write(&fresh_managed, "fresh").unwrap();
        write_with_modified(&unrelated, "keep", old_time);
        fs::create_dir(&managed_directory).unwrap();
        fs::create_dir(dir.join("unrelated-directory")).unwrap();
        write_with_modified(&nested_managed, "nested", old_time);

        assert_eq!(cleanup_expired_tool_results(&dir).unwrap(), 2);
        assert!(!old_managed.exists());
        assert!(!old_preview.exists());
        assert!(fresh_preview.exists());
        assert!(unrelated_preview.exists());
        assert!(fresh_managed.exists());
        assert!(unrelated.exists());
        assert!(managed_directory.is_dir());
        assert!(nested_managed.exists());

        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn missing_directory_is_a_noop() {
        let dir = test_dir();
        assert_eq!(cleanup_expired_tool_results(&dir).unwrap(), 0);
    }

    #[cfg(unix)]
    #[test]
    fn does_not_follow_entry_or_root_symlinks() {
        use std::os::unix::fs::symlink;

        let dir = test_dir();
        let storage = dir.join("storage");
        let outside = dir.join("outside");
        fs::create_dir_all(&storage).unwrap();
        fs::create_dir_all(&outside).unwrap();

        let target = outside.join("target.txt");
        let entry_link = storage.join(format!("read_file_call_1_{OLD_UUID}.txt"));
        write_with_modified(
            &target,
            "outside",
            SystemTime::now() - Duration::from_secs(25 * 60 * 60),
        );
        symlink(&target, &entry_link).unwrap();

        assert_eq!(
            cleanup_tool_results_older_than(&storage, Duration::ZERO).unwrap(),
            0
        );
        assert!(entry_link
            .symlink_metadata()
            .unwrap()
            .file_type()
            .is_symlink());
        assert_eq!(fs::read_to_string(&target).unwrap(), "outside");

        let root_link = dir.join("storage-link");
        symlink(&storage, &root_link).unwrap();
        let error = cleanup_expired_tool_results(&root_link).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::PermissionDenied);
        assert!(entry_link.symlink_metadata().is_ok());

        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn ownership_filter_matches_the_current_persistence_format() {
        assert!(is_managed_tool_result_filename(OsStr::new(&format!(
            "read_file_call_with_underscores_{OLD_UUID}.txt"
        ))));
        assert!(!is_managed_tool_result_filename(OsStr::new("notes.txt")));
        assert!(!is_managed_tool_result_filename(OsStr::new(&format!(
            "read_file_call_1_{OLD_UUID}.json"
        ))));
        assert!(!is_managed_tool_result_filename(OsStr::new(
            "read_file_call_1_550e8400-e29b-51d4-a716-446655440000.txt"
        )));
        assert!(!is_managed_tool_result_filename(OsStr::new(&format!(
            "../read_file_call_1_{OLD_UUID}.txt"
        ))));
    }
}
