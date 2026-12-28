//! A desktop and a CLI can share a binding, but a relay accepts only one
//! active connection per certificate and the group store has a single writer.
use super::*;
use std::fs::{File, OpenOptions};

pub(super) struct Lease {
    _file: Option<File>,
}

impl Lease {
    pub(super) fn acquire(hub: &Connect) -> GroupResult<Self> {
        if !hub.desktop {
            return Ok(Self { _file: None });
        }
        let busy = || {
            GroupError::new(
                "in-use",
                "此账号正由另一进程使用，请先退出正在连接的 WorldBase 桌面端或 CLI。",
            )
        };
        std::fs::create_dir_all(&hub.root).map_err(GroupError::io)?;
        let mut options = OpenOptions::new();
        options.read(true).write(true).create(true).truncate(false);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            options.share_mode(0);
        }
        let file = options.open(hub.root.join(".active.lock")).map_err(|err| {
            if cfg!(windows) && err.raw_os_error() == Some(32) {
                busy()
            } else {
                GroupError::io(err)
            }
        })?;
        #[cfg(unix)]
        {
            use std::os::fd::AsRawFd;
            // SAFETY: the handle stays open throughout flock and for the
            // lifetime of the lease. The OS unlocks it even on process exit.
            if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
                let err = std::io::Error::last_os_error();
                return Err(if err.kind() == std::io::ErrorKind::WouldBlock {
                    busy()
                } else {
                    GroupError::io(err)
                });
            }
        }
        Ok(Self { _file: Some(file) })
    }
}

#[derive(Default)]
pub(super) struct SavedProfiles {
    pub(super) entries: Vec<(String, Value)>,
    pub(super) pending: Option<(String, i64, Value)>,
}

impl SavedProfiles {
    pub(super) fn is_empty(&self) -> bool {
        self.entries.is_empty() && self.pending.is_none()
    }
}

impl Connect {
    pub(super) fn saved_profiles(&self) -> GroupResult<SavedProfiles> {
        if !self.root.try_exists().map_err(GroupError::io)? {
            return Ok(SavedProfiles::default());
        }
        let mut entries = Vec::new();
        let mut pending = None;
        for dir in std::fs::read_dir(&self.root)
            .map_err(GroupError::io)?
            .flatten()
        {
            if !dir.file_type().is_ok_and(|ty| ty.is_dir()) {
                continue;
            }
            let key = dir.file_name().to_string_lossy().to_string();
            if Uuid::parse_str(&key).is_err() {
                continue;
            }
            let path = dir.path().join("binding.json");
            if !path.is_file() {
                if let Some(login) = PendingLogin::read(&dir.path()) {
                    pending = Some((key, login.expires_at, login.request()));
                    continue;
                }
                let file = dir.path().join("pending-pair.json");
                if let Some(expiry) = std::fs::read(file)
                    .ok()
                    .and_then(|s| serde_json::from_slice::<i64>(&s).ok())
                    .filter(|t| *t > 0 && *t <= now() + 86400)
                {
                    pending = Some((key, expiry, json!({"op":"resume"})));
                }
                continue;
            }
            let binding = std::fs::read(path)
                .ok()
                .and_then(|s| serde_json::from_slice::<Value>(&s).ok());
            if let Some(binding) = binding {
                entries.push((key, binding));
            }
        }

        Ok(SavedProfiles { entries, pending })
    }

    /// Cached display metadata only. No listener, private key access or
    /// network activity. Never use this snapshot to authorize a request.
    pub fn saved_accounts(&self) -> GroupResult<Value> {
        let profiles = self.saved_profiles()?;
        let mut accounts = vec![];
        for (_, binding) in profiles.entries.into_iter().take(MAX_PROFILES) {
            let account = &binding["account"];
            let device = &binding["device"];
            if device["accountId"] != account["id"] {
                return Err(invalid());
            }
            accounts.push(json!({
                "account": {"id":id(account,"id")?, "name":field(account,"name")?},
                "device": {"id":id(device,"id")?, "name":field(device,"name")?},
            }));
        }
        let pending = profiles.pending.map(|(_, expiry, request)| {
            json!({
                "expiresAt":expiry, "browserLogin":request["op"]=="resumeLogin",
            })
        });
        Ok(json!({"accounts":accounts,"pending":pending}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn desktop_binding_has_one_writer_and_a_safe_offline_snapshot() {
        let root = std::env::temp_dir().join(format!("wb-profile-{}", Uuid::new_v4()));
        let open = || Connect::at(&root, Arc::new(crate::NoHost), true, PUBLIC_ORIGIN);
        let active = open();
        let observer = open();
        active.restore().await.unwrap();
        assert!(
            !root.exists(),
            "reading unconfigured state must be read-only"
        );
        active.initialize(true).await.unwrap();
        let path = active.root.join(Uuid::new_v4().to_string());
        std::fs::create_dir_all(&path).unwrap();
        let binding = json!({
            "account":{"id":"alice","name":"Alice","token":"unused"},
            "device":{"accountId":"alice","id":"desktop","name":"Work","safetyCode":"unused"},
            "secret":"unused",
        });
        std::fs::write(path.join("binding.json"), binding.to_string()).unwrap();
        let snapshot = observer.saved_accounts().unwrap();
        assert_eq!(snapshot["accounts"][0]["account"]["name"], "Alice");
        assert!(!snapshot.to_string().contains("unused"));
        assert_eq!(observer.restore().await.unwrap_err().code, "in-use");
        assert_eq!(std::fs::read_dir(&path).unwrap().count(), 1);
        active.shutdown().await;
        let _lease = Lease::acquire(&observer).expect("shutdown releases the lease");
        drop(_lease);
        std::fs::remove_dir_all(root).unwrap();
    }
}
