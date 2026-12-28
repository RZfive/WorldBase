//! Mobile-only protection for settings.providers. The database can be restored
//! on another phone, but its device key lives in the OS backup exclusion, above
//! the per-origin/per-account folders removed by Connect logout.
use anyhow::{anyhow, ensure, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use ring::{
    aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM, NONCE_LEN},
    rand::{SecureRandom, SystemRandom},
};
use rusqlite::{Connection, OptionalExtension};
use serde_json::Value;
use std::fs::{self, DirBuilder, OpenOptions};
use std::io::{ErrorKind, Read, Write};
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use zeroize::Zeroizing;

const DEVICE_KEY: &str = ".provider-key-v1";
const KEY_DIR: &str = ".mobile-keys";
const SEALED: &str = "_worldbaseApiKey";

#[cfg(all(test, not(any(target_os = "android", target_os = "ios"))))]
mod tests;

fn unavailable() -> anyhow::Error {
    anyhow!("无法安全保存本机供应商配置。")
}

fn private_directory(dir: &Path) -> Result<()> {
    let meta = fs::symlink_metadata(dir)?;
    // Android can give its files directory write access for the app's own
    // private group. No other group or world-writable directory is accepted.
    // SAFETY: geteuid and getegid have no arguments or memory preconditions.
    let (uid, gid) = unsafe { (libc::geteuid(), libc::getegid()) };
    ensure!(meta.is_dir() && meta.uid() == uid && meta.mode() & 0o002 == 0);
    ensure!(meta.mode() & 0o020 == 0 || (cfg!(target_os = "android") && meta.gid() == gid));
    Ok(())
}

fn key_path(root: &Path, create: bool) -> Result<PathBuf> {
    ensure!(root.is_absolute());
    #[cfg(any(target_os = "android", target_os = "ios"))]
    ensure!(std::env::var_os("WORLDBASE_HOME").as_deref() == Some(root.as_os_str()));
    #[cfg(target_os = "android")]
    if !root.ends_with("files") {
        let parent = root.parent().ok_or_else(unavailable)?;
        ensure!(parent.ends_with("cache"));
        // The cache parent can use a separate app-specific cache GID.
        // The actual temporary root below it must pass the full checks.
        let cache = fs::symlink_metadata(parent)?;
        ensure!(cache.is_dir() && cache.mode() & 0o002 == 0);
        ensure!(cache.uid() == fs::symlink_metadata(root)?.uid());
    }
    #[cfg(target_os = "ios")]
    if root.ends_with("Library/Application Support") {
        if create {
            ensure!(
                std::env::var("WORLDBASE_IOS_CONNECT_EXCLUDED")
                    .ok()
                    .as_deref()
                    == Some("1")
            );
        }
    } else {
        let parent = root.parent().ok_or_else(unavailable)?;
        ensure!(parent.ends_with("tmp"));
        private_directory(parent)?;
    }

    private_directory(root)?;
    let mut dir = root.to_path_buf();
    for child in ["online-groups", "connect", KEY_DIR] {
        dir.push(child);
        if create {
            match DirBuilder::new().mode(0o700).create(&dir) {
                Err(e) if e.kind() == ErrorKind::AlreadyExists => {}
                result => result?,
            }
        }
        private_directory(&dir)?;
    }
    ensure!(fs::symlink_metadata(&dir)?.mode() & 0o777 == 0o700);
    Ok(dir.join(DEVICE_KEY))
}

// Publish a complete key without replacing a concurrent creator or a damaged
// file. The temporary name is also inside the backup exclusion, mode 0600.
fn publish(path: &Path) -> Result<()> {
    let mut bytes = Zeroizing::new([0u8; 32]);
    SystemRandom::new()
        .fill(bytes.as_mut())
        .map_err(|_| unavailable())?;
    publish_private(path, bytes.as_ref())
}

#[cfg(target_os = "ios")]
fn publish_private(path: &Path, bytes: &[u8]) -> Result<()> {
    let temp = path.with_file_name(format!(".provider-{}.tmp", uuid::Uuid::new_v4()));
    let mut file = OpenOptions::new()
        .write(true)
        .mode(0o600)
        .create_new(true)
        .open(&temp)?;
    let result = (|| -> Result<()> {
        file.write_all(bytes)?;
        file.sync_all()?;
        match fs::hard_link(&temp, path) {
            Err(e) if e.kind() == ErrorKind::AlreadyExists => {}
            result => result?,
        }
        Ok(())
    })();
    fs::remove_file(temp)?;
    result
}

// Android denies hard links in app data. Stage a private sibling directory
// instead. POSIX rename can replace the empty KEY_DIR left by an earlier
// failed attempt, but never a directory containing a key (even a damaged one).
// Unix host tests exercise the same publication path as Android.
#[cfg(not(target_os = "ios"))]
fn publish_private(path: &Path, bytes: &[u8]) -> Result<()> {
    let target = path.parent().ok_or_else(unavailable)?;
    let staging = target.with_file_name(format!(".mobile-keys-{}.tmp", uuid::Uuid::new_v4()));
    DirBuilder::new().mode(0o700).create(&staging)?;
    let temp = staging.join(DEVICE_KEY);
    let result = (|| -> std::io::Result<()> {
        let mut file = OpenOptions::new()
            .write(true)
            .mode(0o600)
            .create_new(true)
            .open(&temp)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        fs::rename(&staging, target)
    })();
    if let Err(error) = result {
        let _ = fs::remove_file(temp);
        let _ = fs::remove_dir(staging);
        // Another writer won. The caller reopens and validates the winner.
        if !matches!(error.raw_os_error(), Some(libc::ENOTEMPTY | libc::EEXIST)) {
            return Err(error.into());
        }
    }
    Ok(())
}

fn device_key(root: &Path, create: bool) -> Result<LessSafeKey> {
    let path = key_path(root, create)?;
    let open = || {
        OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(&path)
    };
    let mut file = match open() {
        Err(e) if create && e.kind() == ErrorKind::NotFound => {
            publish(&path)?;
            open()?
        }
        result => result?,
    };
    let meta = file.metadata()?;
    ensure!(meta.is_file() && meta.len() == 32 && meta.nlink() == 1);
    // SAFETY: geteuid has no arguments or memory preconditions.
    ensure!(meta.uid() == unsafe { libc::geteuid() } && meta.mode() & 0o777 == 0o600);
    let mut bytes = Zeroizing::new([0u8; 32]);
    file.read_exact(bytes.as_mut())?;
    Ok(LessSafeKey::new(
        UnboundKey::new(&AES_256_GCM, bytes.as_ref()).map_err(|_| unavailable())?,
    ))
}

// Use a JSON tuple so IDs, URLs and protocol names cannot overlap boundaries.
fn context(entry: &Value) -> Result<Vec<u8>> {
    let id = entry["id"].as_str().ok_or_else(unavailable)?;
    let field = |k: &str| match entry.get(k) {
        None => Ok(""),
        Some(value) => value.as_str().ok_or_else(unavailable),
    };
    Ok(serde_json::to_vec(&(
        "worldbase/mobile/providers/v1",
        id,
        field("baseUrl")?,
        field("apiProtocol")?,
    ))?)
}

fn seal(key: &LessSafeKey, aad: &[u8], secret: &str) -> Result<Value> {
    let mut nonce = [0; NONCE_LEN];
    SystemRandom::new()
        .fill(&mut nonce)
        .map_err(|_| unavailable())?;
    let mut body = Zeroizing::new(secret.as_bytes().to_vec());
    key.seal_in_place_append_tag(
        Nonce::assume_unique_for_key(nonce),
        Aad::from(aad),
        &mut *body,
    )
    .map_err(|_| unavailable())?;
    let packet = STANDARD.encode([nonce.as_slice(), body.as_slice()].concat());
    Ok(Value::String(format!("v1.{packet}")))
}

fn open(key: &LessSafeKey, aad: &[u8], sealed: &Value) -> Option<String> {
    let packet = sealed.as_str()?.strip_prefix("v1.")?;
    let mut bytes = Zeroizing::new(STANDARD.decode(packet).ok()?);
    if bytes.len() < NONCE_LEN + AES_256_GCM.tag_len() {
        return None;
    }
    let (nonce, body) = bytes.split_at_mut(NONCE_LEN);
    let clear = key
        .open_in_place(
            Nonce::try_assume_unique_for_key(nonce).ok()?,
            Aad::from(aad),
            body,
        )
        .ok()?;
    Some(std::str::from_utf8(clear).ok()?.to_owned())
}

pub(super) fn decode(root: &Path, raw: &str) -> Option<Value> {
    let mut value: Value = serde_json::from_str(raw).ok()?;
    if let Some(rows) = value.get_mut("providers").and_then(Value::as_array_mut) {
        let key = std::cell::OnceCell::new();
        for entry in rows {
            let Some(sealed) = entry.as_object_mut()?.remove(SEALED) else {
                continue; // Legacy plaintext: reading never migrates the row.
            };
            let secret = key
                .get_or_init(|| device_key(root, false).ok())
                .as_ref()
                .and_then(|key| open(key, &context(entry).ok()?, &sealed));
            // A different phone can still use the non-sensitive configuration.
            entry["apiKey"] = Value::String(secret.unwrap_or_default());
        }
    }
    Some(value)
}

pub(super) fn encode(root: &Path, conn: &Connection, value: &Value) -> Result<String> {
    // Do not expose paths, provider data, or cryptographic errors to callers.
    encode_inner(root, conn, value).map_err(|_| unavailable())
}

// settings.set can supply raw JSON in addition to the typed provider RPCs.
// Refuse unexpected credential fields instead of persisting them verbatim.
fn contains_plaintext(value: &Value) -> bool {
    match value {
        Value::Object(fields) => fields.iter().any(|(name, v)| {
            if name.eq_ignore_ascii_case("apiKey") || name.eq_ignore_ascii_case("api_key") {
                v.as_str() != Some("")
            } else {
                contains_plaintext(v)
            }
        }),
        Value::Array(values) => values.iter().any(contains_plaintext),
        _ => false,
    }
}

fn encode_inner(root: &Path, conn: &Connection, value: &Value) -> Result<String> {
    let mut output = value.clone();
    let rows = output
        .get_mut("providers")
        .and_then(Value::as_array_mut)
        .ok_or_else(unavailable)?;
    let previous = conn
        .query_row(
            "SELECT value FROM settings WHERE key = 'providers'",
            [],
            |row| row.get::<_, String>(0),
        )
        .optional()?;
    let previous = previous
        .as_deref()
        .and_then(|raw| serde_json::from_str::<Value>(raw).ok());
    let old_rows = previous.as_ref().and_then(|v| v["providers"].as_array());
    // Always verify the write policy for non-empty replacements, including
    // when an earlier empty provider might only need a read of the old key.
    let writing = rows
        .iter()
        .any(|v| v["apiKey"].as_str().is_some_and(|s| !s.is_empty()));
    let mut key = if writing {
        Some(device_key(root, true)?)
    } else {
        None
    };
    for entry in rows {
        ensure!(entry.get(SEALED).is_none() && entry.get("api_key").is_none());
        let aad = context(entry)?;
        let secret = match entry.get("apiKey") {
            None => "",
            Some(v) => v.as_str().ok_or_else(unavailable)?,
        };
        if !secret.is_empty() {
            let packet = seal(key.as_ref().ok_or_else(unavailable)?, &aad, secret)?;
            entry["apiKey"] = Value::String(String::new());
            entry[SEALED] = packet;
        } else if let Some(saved) = old_rows.and_then(|old| {
            old.iter()
                .find(|v| v.get(SEALED).is_some() && context(v).is_ok_and(|old_aad| old_aad == aad))
        }) {
            // An unavailable key was shown as empty. Keep its ciphertext on
            // unrelated edits until the user supplies a replacement or deletes
            // this provider. A readable key can still be explicitly cleared.
            if key.is_none() {
                key = device_key(root, false).ok();
            }
            if key
                .as_ref()
                .and_then(|key| open(key, &aad, &saved[SEALED]))
                .is_none()
            {
                entry[SEALED] = saved[SEALED].clone();
                entry["apiKey"] = Value::String(String::new());
            }
        }
    }
    ensure!(!contains_plaintext(&output));
    Ok(output.to_string())
}
