//! Optional, explicitly installed local encoder. The model directory contains
//! only public weights and vocabulary. User text stays in the scoped store.
//! Inference never performs network or attempts an automatic download.
use super::{
    local_model::{MODEL_FILES, REPO, REVISION},
    reranker, LocalModel, SearchMode, Store,
};
use anyhow::{ensure, Context, Result};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{io::AsyncWriteExt, sync::Notify};

#[derive(Default)]
pub(super) struct Device {
    loaded: Mutex<Loaded>,
    progress: Mutex<Progress>,
}
#[derive(Default)]
struct Loaded {
    model: Option<Arc<LocalModel>>,
    invalid: bool,
}
#[derive(Default)]
struct Progress {
    cancel: Option<Arc<Notify>>,
    received: usize,
    failed: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct DeviceStatus {
    phase: &'static str,
    downloaded_bytes: usize,
    total_bytes: usize,
    repository: &'static str,
    revision: &'static str,
    reranker_repository: &'static str,
    reranker_revision: &'static str,
}

fn complete(dir: &Path) -> bool {
    MODEL_FILES.iter().all(|(name, size, _)| {
        dir.join(name)
            .symlink_metadata()
            .is_ok_and(|m| m.is_file() && m.len() == *size as u64)
    })
}

impl Store {
    pub(super) fn device_directory(&self) -> Result<PathBuf> {
        ensure!(
            self.memory_path != Path::new(":memory:"),
            "a persistent memory store is required"
        );
        let dir = self.memory_path.with_file_name(format!("blink-{REVISION}"));
        if let Ok(metadata) = dir.symlink_metadata() {
            ensure!(metadata.is_dir(), "invalid model directory");
        }
        Ok(dir)
    }

    pub(super) fn device_status(&self) -> DeviceStatus {
        let progress = self.device.progress.lock().unwrap();
        let installed = self.device_directory().is_ok_and(|dir| complete(&dir));
        let phase = if progress.cancel.is_some() {
            "downloading"
        } else if progress.failed {
            "failed"
        } else if let Ok(loaded) = self.device.loaded.try_lock() {
            if loaded.invalid {
                "failed"
            } else if !installed {
                "missing"
            } else if loaded.model.is_some() {
                "ready"
            } else {
                "installed"
            }
        } else {
            "verifying"
        };
        let total_bytes = MODEL_FILES.iter().map(|(_, size, _)| *size).sum();
        DeviceStatus {
            phase,
            downloaded_bytes: if installed && progress.cancel.is_none() {
                total_bytes
            } else {
                progress.received
            },
            total_bytes,
            repository: REPO,
            revision: REVISION,
            reranker_repository: reranker::REPO,
            reranker_revision: reranker::REVISION,
        }
    }

    pub(super) fn detach_device(&self) {
        *self.device.loaded.lock().unwrap() = Loaded::default();
        *self.projections.lock().unwrap() = Default::default();
    }

    /// For isolated tests and benchmarks, share the same read-only encoder.
    pub fn attach_local_model(&self, model: Option<Arc<LocalModel>>) {
        assert_eq!(self.memory_path, Path::new(":memory:"));
        self.detach_device();
        self.device.loaded.lock().unwrap().model = model;
    }

    pub(super) fn semantic_model(&self) -> Option<Arc<LocalModel>> {
        if self.memory_path == Path::new(":memory:") {
            return self.device.loaded.lock().unwrap().model.clone();
        }
        let prefs = self.memory_preferences().ok()?;
        if !prefs.use_memory || prefs.search_mode != SearchMode::Device {
            return None;
        }
        let dir = self.device_directory().ok()?;
        if !complete(&dir) {
            return None;
        }
        let mut loaded = self.device.loaded.lock().unwrap();
        if loaded.model.is_none() && !loaded.invalid {
            match LocalModel::load(&dir) {
                Ok(model) => loaded.model = Some(model),
                Err(_) => {
                    loaded.invalid = true;
                    tracing::warn!(
                        "local memory model validation failed; continuing with lexical search"
                    );
                }
            }
        }
        loaded.model.clone()
    }

    pub fn warm_device(self: &Arc<Self>) {
        if self
            .memory_preferences()
            .is_ok_and(|p| p.use_memory && p.search_mode == SearchMode::Device)
            && self.device_directory().is_ok_and(|dir| complete(&dir))
        {
            let store = Arc::clone(self);
            if let Ok(runtime) = tokio::runtime::Handle::try_current() {
                runtime.spawn_blocking(move || {
                    store.semantic_model();
                });
            }
        }
    }

    pub(super) fn cancel_device(&self) {
        if let Some(cancel) = &self.device.progress.lock().unwrap().cancel {
            cancel.notify_one();
        }
    }

    pub(super) fn remove_device(&self) -> Result<()> {
        let mut progress = self.device.progress.lock().unwrap();
        ensure!(progress.cancel.is_none(), "model download is running");
        let dir = self.device_directory()?;
        for (name, _, _) in MODEL_FILES {
            let path = dir.join(name);
            match fs::remove_file(path) {
                Ok(()) => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(e.into()),
            }
        }
        let _ = fs::remove_dir(dir); // never recursively remove a directory
        *progress = Progress::default();
        self.detach_device();
        Ok(())
    }

    pub(super) fn install_device(self: &Arc<Self>) -> Result<()> {
        let runtime = tokio::runtime::Handle::try_current().context("no background runtime")?;
        let dir = self.device_directory()?;
        let mut progress = self.device.progress.lock().unwrap();
        if progress.cancel.is_some() {
            return Ok(());
        }
        let cancel = Arc::new(Notify::new());
        *progress = Progress {
            cancel: Some(cancel.clone()),
            ..Progress::default()
        };
        let store = Arc::clone(self);
        runtime.spawn(async move {
            let failed = tokio::select! {
                _=cancel.notified()=>false,
                result=store.download(&dir)=>result.is_err()
            };
            // No response URL, local path or signed CDN query in logs/RPCs.
            if failed {
                tracing::warn!("local memory model download or integrity check failed");
            }
            *store.device.progress.lock().unwrap() = Progress {
                failed,
                ..Progress::default()
            };
            if !failed {
                store.detach_device();
                store.warm_device();
            }
        });
        Ok(())
    }

    async fn download(&self, dir: &Path) -> Result<()> {
        tokio::fs::create_dir_all(dir).await?;
        self.device_directory()?;
        let client = reqwest::Client::builder()
            .https_only(true)
            .connect_timeout(Duration::from_secs(20))
            .read_timeout(Duration::from_secs(60))
            .timeout(Duration::from_secs(1800))
            .redirect(reqwest::redirect::Policy::custom(|attempt| {
                if attempt.previous().len() < 6
                    && attempt.url().scheme() == "https"
                    && attempt.url().host_str().is_some_and(|host| {
                        host == "huggingface.co"
                            || host.ends_with(".huggingface.co")
                            || host.ends_with(".hf.co")
                    })
                {
                    attempt.follow()
                } else {
                    attempt.stop()
                }
            }))
            .build()?;
        for (name, size, hash) in MODEL_FILES {
            let path = dir.join(name);
            let existing = path.clone();
            if tokio::task::spawn_blocking(move || valid(&existing, size, hash)).await? {
                self.device.progress.lock().unwrap().received += size;
                continue;
            }
            let (repo, revision, filename) = if let Some(remote) = name.strip_prefix("ranker-") {
                (reranker::REPO, reranker::REVISION, remote)
            } else {
                (REPO, REVISION, name)
            };
            let url = format!(
                "https://huggingface.co/{repo}/resolve/{revision}/{filename}?download=true"
            );
            let mut response = client.get(url).send().await?.error_for_status()?;
            ensure!(
                response.status() == reqwest::StatusCode::OK
                    && response
                        .content_length()
                        .is_none_or(|len| len == size as u64),
                "unexpected download size"
            );
            let temp = PartialFile(dir.join(format!(".{name}-{}.part", uuid::Uuid::new_v4())));
            let mut file = tokio::fs::OpenOptions::new()
                .create_new(true)
                .write(true)
                .open(&temp.0)
                .await?;
            let mut digest = Sha256::new();
            let mut bytes = 0;
            while let Some(chunk) = response.chunk().await? {
                ensure!(chunk.len() <= size - bytes, "model file too large");
                digest.update(&chunk);
                file.write_all(&chunk).await?;
                bytes += chunk.len();
                self.device.progress.lock().unwrap().received += chunk.len();
            }
            ensure!(
                bytes == size && format!("{:x}", digest.finalize()) == hash,
                "model checksum mismatch"
            );
            file.flush().await?;
            file.sync_all().await?;
            drop(file);
            tokio::fs::rename(&temp.0, path).await?;
        }
        Ok(())
    }
}

fn valid(path: &Path, size: usize, hash: &str) -> bool {
    if !path
        .symlink_metadata()
        .is_ok_and(|m| m.is_file() && m.len() == size as u64)
    {
        return false;
    }
    let Ok(mut file) = fs::File::open(path) else {
        return false;
    };
    let mut digest = Sha256::new();
    std::io::copy(&mut file, &mut digest).ok() == Some(size as u64)
        && format!("{:x}", digest.finalize()) == hash
}

struct PartialFile(PathBuf);
impl Drop for PartialFile {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    struct Local(PathBuf);
    impl Drop for Local {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn isolated() -> (Local, Arc<Store>) {
        let home = std::env::temp_dir().join(format!("wb-encoder-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&home).unwrap();
        let store = Arc::new(Store::open(&home.join("app.sqlite")).unwrap());
        (Local(home), store)
    }

    fn update(store: &Arc<Store>, request: Value) -> Value {
        let patch = serde_json::from_value(request).unwrap();
        serde_json::to_value(store.memory_settings(patch).unwrap()).unwrap()
    }

    #[test]
    fn missing_or_tampered_device_models_never_enable_a_provider_or_destroy_other_files() {
        let (_home, store) = isolated();
        assert!(store.configured_embeddings_allowed());
        let dir = store.device_directory().unwrap();
        assert!(serde_json::from_value::<crate::MemoryPreferencesUpdate>(
            json!({"deviceAction":"install","url":"untrusted"})
        )
        .is_err());
        assert_eq!(
            update(&store, json!({"searchMode":"device"}))["device"]["phase"],
            "missing"
        );
        assert!(!store.configured_embeddings_allowed() && store.semantic_model().is_none());
        fs::create_dir_all(&dir).unwrap();
        for (name, size, _) in MODEL_FILES {
            fs::File::create(dir.join(name))
                .unwrap()
                .set_len(size as u64)
                .unwrap();
        }
        fs::write(dir.join("other"), "keep").unwrap();
        assert!(store.semantic_model().is_none());
        assert_eq!(update(&store, json!({}))["device"]["phase"], "failed");
        assert!(!store.configured_embeddings_allowed());
        let status = update(&store, json!({"deviceAction":"remove"}));
        assert_eq!(status["searchMode"], "lexical");
        assert_eq!(status["device"]["phase"], "missing");
        assert_eq!(fs::read_to_string(dir.join("other")).unwrap(), "keep");
        assert!(!store.configured_embeddings_allowed());
    }

    #[test]
    #[ignore = "requires verified public model files in WORLDBASE_EVAL_MODEL_DIR"]
    fn installed_model_reload_and_disable() {
        let (home, store) = isolated();
        let dir = store.device_directory().unwrap();
        fs::create_dir_all(&dir).unwrap();
        let src = PathBuf::from(std::env::var_os("WORLDBASE_EVAL_MODEL_DIR").unwrap());
        for (name, _, _) in MODEL_FILES {
            fs::copy(src.join(name), dir.join(name)).unwrap();
        }
        update(&store, json!({"searchMode":"device"}));
        assert!(store.semantic_model().is_some());
        assert_eq!(update(&store, json!({}))["device"]["phase"], "ready");
        drop(store);
        let store = Arc::new(Store::open(&home.0.join("app.sqlite")).unwrap());
        assert!(store.semantic_model().is_some());
        update(&store, json!({"useMemory":false}));
        assert!(store.semantic_model().is_none());
        assert_eq!(update(&store, json!({}))["device"]["phase"], "installed");
        update(&store, json!({"deviceAction":"remove"}));
        assert!(!dir.exists());
    }

    #[tokio::test]
    #[ignore = "downloads the pinned public encoder into a disposable test store"]
    async fn install_public_device_model() {
        let (_home, store) = isolated();
        let dir = store.device_directory().unwrap();
        store.download(&dir).await.unwrap();
        let settings = update(&store, json!({"searchMode":"device"}));
        assert_eq!(settings["device"]["totalBytes"], 358749994usize);
        assert!(store.semantic_model().is_some());
        update(&store, json!({"deviceAction":"remove"}));
        assert!(!dir.exists());
    }
}
