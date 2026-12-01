//! How the channel's two files are read and written.
//!
//! Both are the user's alone to read: one of them has the private key of this
//! instance's identity. Each is written whole under a name of its own and then
//! moved into place, so that a crash in the middle leaves either the old file
//! or the new one, never half of either.

use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

/// More than either file can grow to by legitimate means. A larger one is not
/// a file of ours and is not read into memory.
const MAX_FILE_BYTES: u64 = 4 * 1024 * 1024;

/// The whole of a file that belongs to the channel.
pub(crate) fn read(path: &Path) -> io::Result<Vec<u8>> {
    let file = File::open(path)?;
    let mut bytes = Vec::new();
    file.take(MAX_FILE_BYTES + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_FILE_BYTES {
        return Err(io::Error::other("larger than a file of the channel can be"));
    }
    Ok(bytes)
}

/// Replace whatever is at `path` with `bytes`, readable by the owner only.
pub(crate) fn write_private(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let directory = match path.parent() {
        // A bare file name means here.
        Some(parent) if !parent.as_os_str().is_empty() => parent,
        _ => Path::new("."),
    };
    fs::create_dir_all(directory)?;
    let name = path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| "channel".to_string());
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |since| since.as_nanos());
    // Hidden, and unique to this write: two processes sharing a directory must not write over each other's half.
    let temporary = directory.join(format!(".{name}.{}.{stamp}.tmp", std::process::id()));

    let written = (|| {
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        // The usual way of making a file keeps the owner's own bits whatever the rest of the system allows.
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt as _;
            options.mode(0o600);
        }
        let mut file = options.open(&temporary)?;
        file.write_all(bytes)?;
        // The rename below must not be the first thing to reach the disk.
        file.sync_all()?;
        fs::rename(&temporary, path)
    })();
    if written.is_err() {
        // A temporary file with a private key in it must not be left behind.
        let _ = fs::remove_file(&temporary);
    }
    written
}

/// Move the file at `path` out of the way under a name that says what it is,
/// and leave it there: a file that cannot be understood is still the only
/// copy of what it held. Where it was moved to is returned.
///
/// Nothing is ever written over: an earlier file set aside the same
/// microsecond gets a number after its name rather than a replacement.
pub(crate) fn set_aside(path: &Path) -> io::Result<PathBuf> {
    let directory = match path.parent() {
        // A bare file name means here.
        Some(parent) if !parent.as_os_str().is_empty() => parent,
        _ => Path::new("."),
    };
    let name = path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| "channel".to_string());
    let (stem, extension) = name
        .rsplit_once('.')
        // A name that starts with the dot is a name with no extension.
        .filter(|(stem, _)| !stem.is_empty())
        .unwrap_or((name.as_str(), ""));
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |since| since.as_micros());
    let mut ordinal = 0u32;
    loop {
        let mut kept = format!("{stem}.corrupt-{stamp}-{ordinal}");
        if !extension.is_empty() {
            kept.push('.');
            kept.push_str(extension);
        }
        let kept = directory.join(kept);
        if kept.symlink_metadata().is_err() {
            return fs::rename(path, &kept).map(|()| kept);
        }
        ordinal += 1;
    }
}
