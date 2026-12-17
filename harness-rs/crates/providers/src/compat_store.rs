//! Optional compatibility memory. Only write fingerprints and successful
//! parameter adjustments here, never requests, credentials or error text.
use serde::{de::DeserializeOwned, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::Read,
    path::{Path, PathBuf},
};

const MAX_BYTES: u64 = 1024 * 1024;

pub(crate) fn fingerprint(parts: &[&str]) -> String {
    let mut digest = Sha256::new();
    for part in parts {
        digest.update((part.len() as u64).to_be_bytes());
        digest.update(part.as_bytes());
    }
    format!("{:x}", digest.finalize())
}

fn location(filename: &str) -> Option<PathBuf> {
    // Mobile and embedded callers can have no disk profile. Unit tests
    // must never pick up or overwrite the user's compatibility settings.
    if cfg!(test) {
        return None;
    }
    std::env::var_os("WORLDBASE_HOME")
        .filter(|home| !home.is_empty())
        .map(|home| PathBuf::from(home).join(filename))
}

pub(crate) fn load<T: DeserializeOwned + Default>(filename: &str) -> T {
    location(filename)
        .and_then(|path| read(&path))
        .unwrap_or_default()
}

fn read<T: DeserializeOwned>(path: &Path) -> Option<T> {
    let mut bytes = Vec::new();
    fs::File::open(path)
        .ok()?
        .take(MAX_BYTES + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() as u64 > MAX_BYTES {
        return None;
    }
    serde_json::from_slice(&bytes).ok()
}

pub(crate) fn save<T: Serialize>(filename: &str, value: &T) {
    if let Some(path) = location(filename) {
        // A read-only profile must never turn a paid success into a failure.
        let _ = write(&path, value);
    }
}

fn write<T: Serialize>(path: &Path, value: &T) -> std::io::Result<()> {
    let bytes = serde_json::to_vec(value)?;
    if bytes.len() as u64 > MAX_BYTES {
        return Ok(());
    }
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp = path.with_extension(format!("{}.tmp", uuid::Uuid::new_v4()));
    let result = fs::write(&tmp, bytes).and_then(|_| fs::rename(&tmp, path));
    if result.is_err() {
        let _ = fs::remove_file(tmp);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fingerprints_separate_components_without_storing_secrets() {
        let key = fingerprint(&["endpoint", "secret"]);
        assert_eq!(key.len(), 64);
        assert!(!key.contains("secret"));
        assert_ne!(key, fingerprint(&["endpoints", "ecret"]));
        assert_ne!(key, fingerprint(&["endpoint", "other-key"]));
    }

    #[test]
    fn replaces_only_complete_profiles_and_ignores_corruption() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let path = dir.join("images.json");
        write(&path, &vec![1]).unwrap();
        write(&path, &vec![2, 3]).unwrap();
        assert_eq!(read::<Vec<u32>>(&path), Some(vec![2, 3]));
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
        fs::write(&path, "{").unwrap();
        assert!(read::<Vec<u32>>(&path).is_none());
        fs::remove_dir_all(dir).unwrap();
    }
}
