//! What is kept between runs: the files under the data directory.
//!
//! The directory is the one the TypeScript store made, and the files in it
//! are read as it read them, so a profile from before the move into Rust
//! opens unchanged. Each write goes to a temporary file beside the real one
//! and is renamed over it, so a file is never seen half written.

use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::text::{decode_base64, encode_base64, now_iso, sanitize_id};
use crate::types::{defaults, GroupRecord, Identity, InboxItem};

/// What an attachment is cached as: the file, base64.
#[derive(Serialize)]
struct AttachmentFile<'a> {
    #[serde(rename = "dataBase64")]
    data_base64: &'a str,
}

/// The files of one instance.
#[derive(Debug, Clone)]
pub(crate) struct Store {
    /// Group records, credentials included.
    groups_dir: PathBuf,
    /// Attachment caches, one directory per group.
    files_dir: PathBuf,
    /// Group records that are kept but never read again. Made the first time
    /// one is put there, so that an installation that never had one has no
    /// empty directory to wonder about.
    archive_dir: PathBuf,
    identity_path: PathBuf,
    inbox_path: PathBuf,
    /// What became of an inbox file that could not be read, once: what is
    /// said of it is said once, however often the inbox is read afterwards.
    inbox_aside: Arc<Mutex<Aside>>,
}

#[derive(Deserialize, Serialize)]
pub(crate) struct AgentGrant {
    pub agent_member_id: String,
    pub agent_joined_at: String,
    pub peer_id: String,
    pub peer_joined_at: String,
}

/// What became of an inbox file that could not be read.
#[derive(Debug, Default)]
struct Aside {
    /// Whether the log has already said what became of the file.
    said: bool,
    /// Whether the file could not be moved out of the way either, and is left
    /// where it is: nothing is written over it.
    left_alone: bool,
}

impl Store {
    pub(crate) fn agent_grants(&self, group_id: &str) -> io::Result<Vec<AgentGrant>> {
        let path = self.agent_grant_path(group_id);
        match read_json(&path) {
            Ok(value) => serde_json::from_value(value).map_err(io::Error::other),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(Vec::new()),
            Err(error) => Err(error),
        }
    }

    pub(crate) fn save_agent_grants(
        &self,
        group_id: &str,
        grants: &[AgentGrant],
    ) -> io::Result<()> {
        write_json_atomic(&self.agent_grant_path(group_id), &grants)
    }

    fn agent_grant_path(&self, group_id: &str) -> PathBuf {
        self.groups_dir
            .join(format!("{}.grants", sanitize_id(group_id)))
    }
    /// Opens the directory, making the two subdirectories if they are not
    /// there yet.
    pub(crate) fn open(data_dir: &Path) -> io::Result<Self> {
        let groups_dir = data_dir.join("groups");
        let files_dir = data_dir.join("files");
        fs::create_dir_all(&groups_dir)?;
        fs::create_dir_all(&files_dir)?;
        Ok(Self {
            groups_dir,
            files_dir,
            archive_dir: data_dir.join("archive"),
            identity_path: data_dir.join("identity.json"),
            inbox_path: data_dir.join("inbox.json"),
            inbox_aside: Arc::new(Mutex::new(Aside::default())),
        })
    }

    /// The identity as saved, or a new one where there is no file yet. A new
    /// identity is written at once, so that the id this instance goes by is
    /// the same after the next start.
    ///
    /// A file that is there and cannot be read is not touched, and the error
    /// names it: what is in it may still be the person's, and an instance
    /// that took another identity without a word would be a stranger to every
    /// group it is in. One that is there and cannot be parsed is kept as it
    /// is under another name, and a new identity is made, as a file cut off
    /// half way never kept the service from starting.
    pub(crate) fn load_identity(&self) -> io::Result<Identity> {
        match read_json(&self.identity_path) {
            Ok(value) => Ok(Identity::normalize(Some(&value))),
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                self.save_identity(&new_identity())
            }
            Err(error) if error.kind() == io::ErrorKind::InvalidData => {
                let kept = set_aside(&self.identity_path).map_err(|kept_error| {
                    io::Error::new(
                        kept_error.kind(),
                        format!(
                            "{}: {error}, and it could not be moved out of the way: {kept_error}",
                            self.identity_path.display()
                        ),
                    )
                })?;
                tracing::warn!(
                    path = %self.identity_path.display(),
                    kept = %kept.display(),
                    %error,
                    "online groups: the identity could not be parsed; it is set aside and a new one is made"
                );
                self.save_identity(&new_identity())
            }
            Err(error) => Err(io::Error::new(
                error.kind(),
                format!("{}: {error}", self.identity_path.display()),
            )),
        }
    }

    /// The identity tidied up, with the moment of the saving on it.
    pub(crate) fn save_identity(&self, identity: &Identity) -> io::Result<Identity> {
        let value = stamped(identity)?;
        let normalized = Identity::normalize(Some(&value));
        write_json_atomic(&self.identity_path, &normalized)?;
        Ok(normalized)
    }

    /// Every group that reads, the most recently changed first.
    pub(crate) fn list_groups(&self) -> Vec<GroupRecord> {
        let Ok(entries) = fs::read_dir(&self.groups_dir) else {
            return Vec::new();
        };
        let mut groups: Vec<GroupRecord> = Vec::new();
        for entry in entries.flatten() {
            let is_group_file = entry
                .file_name()
                .to_str()
                .is_some_and(|name| name.ends_with(".json"));
            if !is_group_file {
                continue;
            }
            // A damaged group must not take down every other group.
            let Ok(value) = read_json(&entry.path()) else {
                continue;
            };
            if let Some(group) = GroupRecord::normalize(&value) {
                groups.push(group);
            }
        }
        // A stable sort, so groups changed in the same millisecond keep the
        // order the directory listed them in.
        groups.sort_by(|left, right| right.updated_at.cmp(&left.updated_at));
        groups
    }

    /// One group by id, or `None` when there is none that reads.
    pub(crate) fn get_group(&self, id: &str) -> Option<GroupRecord> {
        let safe_id = sanitize_id(id);
        if safe_id.is_empty() {
            return None;
        }
        let value = read_json(&self.group_path(&safe_id)).ok()?;
        GroupRecord::normalize(&value)
    }

    /// Writes a group with the moment of the writing on it.
    pub(crate) fn save_group(&self, group: &GroupRecord) -> io::Result<GroupRecord> {
        let value = stamped(group)?;
        let normalized = GroupRecord::normalize(&value).ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::InvalidData,
                crate::messages::INVALID_GROUP_RECORD,
            )
        })?;
        write_json_atomic(&self.group_path(&normalized.id), &normalized)?;
        Ok(normalized)
    }

    /// Takes a group and its attachment cache away. `false` when there was no
    /// group file to take away.
    pub(crate) fn delete_group(&self, id: &str) -> bool {
        let safe_id = sanitize_id(id);
        if fs::remove_file(self.group_path(&safe_id)).is_err() {
            return false;
        }
        let _ = fs::remove_file(self.agent_grant_path(id));
        // The group is gone already: a cache that will not go must not fail
        // the delete.
        if let Err(error) = fs::remove_dir_all(self.attachment_dir(&safe_id)) {
            if error.kind() != io::ErrorKind::NotFound {
                tracing::debug!(%error, group = %safe_id, "attachment cache of a deleted group stayed behind");
            }
        }
        true
    }

    /// Keeps the record of a group as it is on disk, byte for byte, under
    /// `archive/<id>.json`, and then takes the group away. For a group that
    /// is no longer this instance's though nobody could say so at the time:
    /// dissolved by its owner, or this instance taken out of it. What was
    /// said in it is still the person's to look back at, so it is not simply
    /// thrown away; nothing reads it again.
    ///
    /// A record already under that name is written over, as the later copy of
    /// the same group. The copy is written before the group is taken away, so
    /// one that could not be kept leaves the group exactly where it was.
    /// `Ok(false)` when there was no group to take away.
    pub(crate) fn archive_group(&self, id: &str) -> io::Result<bool> {
        let safe_id = sanitize_id(id);
        let path = self.group_path(&safe_id);
        let record = match fs::read(&path) {
            Ok(record) => record,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(false),
            Err(error) => return Err(error),
        };
        fs::create_dir_all(&self.archive_dir)?;
        write_atomic(&self.archive_dir.join(format!("{}.json", safe_id)), &record)?;
        self.delete_group(&safe_id);
        Ok(true)
    }

    /// Every inbox entry that reads, the most recently changed first.
    ///
    /// A file that is there and cannot be read or parsed is kept under
    /// another name and the inbox starts empty ([`Store::set_inbox_aside`]):
    /// an invitation or a request that arrived before must not be lost by
    /// the next one written over it, unreadable or not.
    pub(crate) fn list_inbox(&self) -> Vec<InboxItem> {
        let value = match read_json(&self.inbox_path) {
            Ok(value) => value,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Vec::new(),
            Err(error) => {
                self.set_inbox_aside(&error);
                return Vec::new();
            }
        };
        let Value::Array(items) = value else {
            self.set_inbox_aside(&io::Error::new(
                io::ErrorKind::InvalidData,
                "not a list of entries",
            ));
            return Vec::new();
        };
        let mut inbox: Vec<InboxItem> = items.iter().filter_map(InboxItem::normalize).collect();
        inbox.sort_by(|left, right| right.updated_at.cmp(&left.updated_at));
        inbox
    }

    /// One inbox entry by id.
    pub(crate) fn get_inbox_item(&self, id: &str) -> Option<InboxItem> {
        let wanted = sanitize_id(id);
        self.list_inbox().into_iter().find(|item| item.id == wanted)
    }

    /// Writes an inbox entry, replacing the one with the same id and putting
    /// it first.
    pub(crate) fn save_inbox_item(&self, item: &InboxItem) -> io::Result<InboxItem> {
        if self
            .inbox_aside
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .left_alone
        {
            // What could not be read could not be moved out of the way
            // either: writing now would be writing over it.
            return Err(io::Error::other(format!(
                "{}: the inbox could not be read, and is left as it is: nothing is written over it",
                self.inbox_path.display()
            )));
        }
        let value = stamped(item)?;
        let normalized = InboxItem::normalize(&value).ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::InvalidData,
                crate::messages::INVALID_INBOX_ITEM,
            )
        })?;
        let mut items: Vec<InboxItem> = self
            .list_inbox()
            .into_iter()
            .filter(|existing| existing.id != normalized.id)
            .collect();
        items.insert(0, normalized.clone());
        write_json_atomic(&self.inbox_path, &items)?;
        Ok(normalized)
    }

    /// Caches the file of an attachment this instance has.
    pub(crate) fn save_attachment(
        &self,
        group_id: &str,
        attachment_id: &str,
        data: &[u8],
    ) -> io::Result<()> {
        let dir = self.attachment_dir(group_id);
        fs::create_dir_all(&dir)?;
        let file = AttachmentFile {
            data_base64: &encode_base64(data),
        };
        write_json_atomic(&dir.join(sanitize_id(attachment_id)), &file)
    }

    /// A cached attachment, or `None` when it is not there or does not read.
    /// The base64 is read the way Node read it, so a file written by either
    /// version gives the same bytes.
    pub(crate) fn read_attachment(&self, group_id: &str, attachment_id: &str) -> Option<Vec<u8>> {
        let path = self
            .attachment_dir(group_id)
            .join(sanitize_id(attachment_id));
        let value = read_json(&path).ok()?;
        let encoded = value.get("dataBase64")?.as_str()?;
        Some(decode_base64(encoded))
    }

    /// Keeps an inbox file that cannot be read under another name, once, and
    /// says what became of it in the log. What is written after this is a new
    /// inbox; the file that did not read stays where it can be looked at.
    fn set_inbox_aside(&self, error: &io::Error) {
        let mut aside = self
            .inbox_aside
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        if aside.said {
            return;
        }
        aside.said = true;
        match set_aside(&self.inbox_path) {
            Ok(kept) => tracing::warn!(
                path = %self.inbox_path.display(),
                kept = %kept.display(),
                why = %error,
                "online groups: the inbox could not be read; it is set aside and the inbox starts empty"
            ),
            Err(move_error) => {
                aside.left_alone = true;
                tracing::warn!(
                    path = %self.inbox_path.display(),
                    why = %error,
                    %move_error,
                    "online groups: the inbox could not be read, nor moved out of the way; nothing is written over it"
                );
            }
        }
    }

    /// Where a group record is, by id as it is saved.
    fn group_path(&self, id: &str) -> PathBuf {
        self.groups_dir.join(format!("{}.json", sanitize_id(id)))
    }

    /// Where a group's attachment cache is.
    fn attachment_dir(&self, group_id: &str) -> PathBuf {
        self.files_dir.join(sanitize_id(group_id))
    }

    /// The record of a group as it is on disk, credentials included. For
    /// looking at the files themselves, which only the tests do.
    #[cfg(test)]
    pub(crate) fn read_group_file(&self, id: &str) -> io::Result<Value> {
        read_json(&self.group_path(id))
    }

    /// The identity file as it is on disk.
    #[cfg(test)]
    pub(crate) fn read_identity_file(&self) -> io::Result<Value> {
        read_json(&self.identity_path)
    }

    /// The inbox file as it is on disk.
    #[cfg(test)]
    pub(crate) fn read_inbox_file(&self) -> io::Result<Value> {
        read_json(&self.inbox_path)
    }

    /// An attachment cache file as it is on disk.
    #[cfg(test)]
    pub(crate) fn read_attachment_file(
        &self,
        group_id: &str,
        attachment_id: &str,
    ) -> io::Result<Value> {
        read_json(
            &self
                .attachment_dir(group_id)
                .join(sanitize_id(attachment_id)),
        )
    }
}

/// The identity of an instance that has none yet.
fn new_identity() -> Identity {
    Identity::normalize(Some(&json!({
        "displayName": defaults::DISPLAY_NAME
    })))
}

/// Moves a file that cannot be read out of the way, under a name made from
/// its own and the moment: `identity.json` becomes
/// `identity.unreadable-<when>.json`. The moment goes in in the order the
/// names sort, so the file set aside last is listed last. The file is renamed
/// and not copied: what was in it is kept exactly, and no second copy of it
/// is left beside.
fn set_aside(path: &Path) -> io::Result<PathBuf> {
    let when = now_iso().replace([':', '.'], "-");
    let stem = path
        .file_stem()
        .map(|stem| stem.to_string_lossy().into_owned())
        .unwrap_or_default();
    let kept = path.with_file_name(format!("{stem}.unreadable-{when}.json"));
    fs::rename(path, &kept)?;
    Ok(kept)
}

/// The record as JSON with `updatedAt` set to now. The caller never gets a
/// say in that field: it is the moment of saving.
fn stamped(record: &impl Serialize) -> io::Result<Value> {
    let mut value = serde_json::to_value(record)
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
    if let Some(fields) = value.as_object_mut() {
        fields.insert("updatedAt".to_string(), Value::String(now_iso()));
    }
    Ok(value)
}

/// A whole JSON file, or an error for anything that is not one.
fn read_json(path: &Path) -> io::Result<Value> {
    let text = fs::read_to_string(path)?;
    serde_json::from_str(&text).map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))
}

/// Writes beside the file and renames over it. The temporary name carries the
/// process and the moment, so two writers never share one.
pub(crate) fn write_json_atomic(path: &Path, value: &impl Serialize) -> io::Result<()> {
    let text = serde_json::to_string_pretty(value)
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
    write_atomic(path, text.as_bytes())
}

/// The same, for bytes that are already what the file holds.
fn write_atomic(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|passed| passed.as_millis())
        .unwrap_or(0);
    let temp_path = PathBuf::from(format!(
        "{}.{}.{}.tmp",
        path.display(),
        std::process::id(),
        now_ms
    ));
    let written = (|| {
        let mut file = fs::File::create(&temp_path)?;
        file.write_all(bytes)?;
        drop(file);
        fs::rename(&temp_path, path)
    })();
    if written.is_err() {
        // Nothing is left beside the file to be mistaken for it later.
        let _ = fs::remove_file(&temp_path);
    }
    written
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn attachment_file_is_base64_under_the_field_the_typescript_store_wrote() {
        let file = AttachmentFile {
            data_base64: "AAEC",
        };
        assert_eq!(
            serde_json::to_string(&file).expect("serialise"),
            "{\"dataBase64\":\"AAEC\"}"
        );
    }
}
