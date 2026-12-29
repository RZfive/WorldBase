//! Per-turn compiler and download caches. A job outliving the agent turn
//! retains a lease only on its own workspace's writable data.
use super::*;
use std::{
    collections::HashMap,
    future::Future,
    sync::{Arc, Mutex},
};
use tempfile::TempDir;

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
enum Access {
    Workspace,
    ReadOnly,
    Verification,
}

pub(super) fn private_dir(prefix: &str) -> Result<TempDir> {
    let mut builder = tempfile::Builder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        builder.permissions(std::fs::Permissions::from_mode(0o700));
    }
    Ok(builder.prefix(prefix).tempdir()?)
}

#[derive(Debug)]
pub(super) struct Directory {
    _lease: TempDir,
    pub path: PathBuf,
    updates: Mutex<Vec<Registry>>,
    // A verification may consume prior package downloads. It must never
    // publish its own artifacts to the writable checkout.
    downloads: Option<Arc<Directory>>,
}

impl Directory {
    fn new(downloads: Option<Arc<Directory>>) -> Result<Self> {
        let dir = private_dir("wb-build-")?;
        // A writable extraction directory separate from the immutable
        // registry archives. Create it before publishing any child paths.
        std::fs::create_dir(dir.path().join("cargo-src"))?;
        Ok(Self {
            path: dir.path().canonicalize()?,
            _lease: dir,
            updates: Mutex::default(),
            downloads,
        })
    }

    /// The caller supplies fixed relative names, never paths from a guest.
    /// Only return the exact directory, not a link chosen by a prior job.
    pub fn staged(&self, family: Registry, relative: &Path) -> Option<PathBuf> {
        let source = self.downloads.as_ref()?;
        if !source.updates.lock().ok()?.contains(&family)
            || relative.as_os_str().is_empty()
            || !relative
                .components()
                .all(|c| matches!(c, std::path::Component::Normal(_)))
        {
            return None;
        }
        let path = source.path.join(relative);
        (path.canonicalize().ok()? == path && path.is_dir()).then_some(path)
    }

    /// Never populate a path the guest has already seen from the host.
    /// When a tool must fetch packages, use an independent writable store
    /// and keep using it for subsequent offline commands in the same turn.
    pub fn writable_stores(&self, profile: Profile) -> Result<Vec<Registry>> {
        ensure!(
            self.path.canonicalize()? == self.path && self.path.is_dir(),
            "build cache changed"
        );
        let mut updates = self
            .updates
            .lock()
            .map_err(|_| anyhow::anyhow!("build cache unavailable"))?;
        if let Profile::Dependencies(registry) = profile {
            if !updates.contains(&registry) {
                updates.push(registry);
            }
        }
        Ok(updates.clone())
    }
}

#[derive(Default)]
struct Entries {
    copies: HashMap<PathBuf, PathBuf>,
    caches: HashMap<(PathBuf, Access), Arc<Directory>>,
}

#[derive(Default, Clone)]
pub struct BuildCache(Arc<Mutex<Entries>>);

tokio::task_local! {
    static ACTIVE: BuildCache;
}

impl BuildCache {
    pub async fn scope<F: Future>(&self, work: F) -> F::Output {
        ACTIVE.scope(self.clone(), work).await
    }
}

pub(super) fn register_copy(source: PathBuf, copy: PathBuf) {
    let _ = ACTIVE.try_with(|active| {
        if let Ok(mut entries) = active.0.lock() {
            entries.copies.insert(copy, source);
        }
    });
}

pub(super) fn source(root: &Path) -> Option<PathBuf> {
    ACTIVE
        .try_with(|active| active.0.lock().ok()?.copies.get(root).cloned())
        .ok()
        .flatten()
}

pub(super) fn acquire(root: &Path, profile: Profile) -> Result<Arc<Directory>> {
    let Ok(active) = ACTIVE.try_with(Clone::clone) else {
        return Ok(Arc::new(Directory::new(None)?));
    };
    let mut entries = active
        .0
        .lock()
        .map_err(|_| anyhow::anyhow!("build cache unavailable"))?;
    let key = match entries.copies.get(root) {
        Some(source) => (source.clone(), Access::Verification),
        None if profile == Profile::ReadOnly => (root.to_owned(), Access::ReadOnly),
        None => (root.to_owned(), Access::Workspace),
    };
    if let Some(dir) = entries.caches.get(&key) {
        return Ok(dir.clone());
    }
    let downloads = if key.1 == Access::Verification {
        let source = (key.0.clone(), Access::Workspace);
        let lease = match entries.caches.entry(source) {
            std::collections::hash_map::Entry::Occupied(entry) => entry.into_mut(),
            std::collections::hash_map::Entry::Vacant(entry) => {
                entry.insert(Arc::new(Directory::new(None)?))
            }
        };
        Some(lease.clone())
    } else {
        None
    };
    let cache = Arc::new(Directory::new(downloads)?);
    entries.caches.insert(key, cache.clone());
    Ok(cache)
}
