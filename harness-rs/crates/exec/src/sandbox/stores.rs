//! Read-only local package data with a private HOME and writable build outputs.
//! The normal tool (including one invoked by an arbitrary wrapper) resolves
//! versions, lockfiles and integrity. Never run a package manager on the host.
use super::*;
use development::{dependency_dir, home, host_dir};
use std::fs;

struct Views<'a> {
    root: &'a Path,
    tmp: &'a Path,
    cache: &'a cache::Directory,
    read: &'a mut Vec<PathBuf>,
    vars: &'a mut BTreeMap<OsString, OsString>,
    updates: Vec<Registry>,
}

impl Views<'_> {
    #[cfg(unix)]
    fn gradle_wrapper(&mut self, host: &Path) -> Result<()> {
        use std::os::unix::fs::symlink;
        let Some(dists) = dependency_dir(&host.join("wrapper/dists"), self.root) else {
            return Ok(());
        };
        // Gradle writes a .lck beside the downloaded distribution. Give it
        // a private parent and link only complete, preinstalled versions.
        let view = self.tmp.join(".gradle");
        let mut found = false;
        for version in fs::read_dir(&dists)
            .into_iter()
            .flatten()
            .flatten()
            .take(64)
        {
            let folder = version.path();
            let Some(name) = version.file_name().to_str().map(str::to_owned) else {
                continue;
            };
            let Some((sdk, kind)) = name.rsplit_once('-') else {
                continue;
            };
            if !sdk.starts_with("gradle-")
                || !matches!(kind, "all" | "bin")
                || !version.file_type().is_ok_and(|ty| ty.is_dir())
            {
                continue;
            }
            for hash in fs::read_dir(&folder)
                .into_iter()
                .flatten()
                .flatten()
                .take(16)
            {
                if !hash.file_type().is_ok_and(|ty| ty.is_dir()) {
                    continue;
                }
                let source = hash.path();
                let marker = format!("{name}.zip.ok");
                if !source.join(&marker).is_file() || !source.join(sdk).join("bin/gradle").is_file()
                {
                    continue;
                }
                let dst = view
                    .join("wrapper/dists")
                    .join(&name)
                    .join(hash.file_name());
                fs::create_dir_all(&dst)?;
                symlink(source.join(sdk), dst.join(sdk))?;
                symlink(source.join(&marker), dst.join(&marker))?;
                found = true;
            }
        }
        if found {
            self.read.push(dists);
            self.set("GRADLE_USER_HOME", view);
            // A "single-use" daemon still requires a second process and
            // unbounded loopback connections. Ask Gradle to use the current
            // JVM, whose options are supplied by the wrapper. This affects
            // the Gradle launcher only, never the test JVM's own agents.
            self.vars.entry("GRADLE_OPTS".into()).or_insert_with(||
                "-Dorg.gradle.daemon=false -Dorg.gradle.jvmargs= -Dorg.gradle.internal.instrumentation.agent=false".into());
        }
        Ok(())
    }
    // Only create links in a freshly allocated, unpublished job directory.
    // A shared writable store can contain guest-controlled symlinks.
    fn link(&mut self, from: &Path, to: &Path) -> Result<bool> {
        let Some(source) = dependency_dir(from, self.root) else {
            return Ok(false);
        };
        self.link_source(source, to)
    }

    fn link_source(&mut self, source: PathBuf, to: &Path) -> Result<bool> {
        self.read.push(source.clone());
        fs::create_dir_all(to.parent().context("empty dependency path")?)?;
        #[cfg(unix)]
        std::os::unix::fs::symlink(source, to)?;
        #[cfg(windows)]
        if std::os::windows::fs::symlink_dir(&source, to).is_err() {
            // Windows can deny symlink creation to a normal user. The
            // caller can still address a standalone data directory directly.
            return Ok(false);
        }
        Ok(true)
    }

    fn set(&mut self, key: &str, path: PathBuf) {
        self.vars.insert(key.into(), path.into_os_string());
    }

    fn store(
        &mut self,
        family: Registry,
        key: &str,
        name: &str,
        source: PathBuf,
        parts: &[&str],
    ) -> Result<()> {
        let mut path = self.cache.path.join(name);
        if !self.updates.contains(&family) {
            // A standalone content store needs no overlay. Preserve its
            // stable path in lock metadata (e.g. pnpm's .modules.yaml).
            if parts == [""] {
                if let Some(store) = self
                    .cache
                    .staged(family, Path::new(name))
                    .or_else(|| dependency_dir(&source, self.root))
                {
                    self.read.push(store.clone());
                    path = store;
                }
                self.set(key, path);
                return Ok(());
            }
            let view = self.tmp.join(name);
            let mut found = false;
            for part in parts {
                found |= if let Some(data) = self.cache.staged(family, &Path::new(name).join(part))
                {
                    self.link_source(data, &view.join(part))?
                } else {
                    self.link(&source.join(part), &view.join(part))?
                };
            }
            if found {
                path = view;
            }
        }
        self.set(key, path);
        Ok(())
    }

    fn packages(&mut self, home: &Path) -> Result<()> {
        let xdg = host_dir("XDG_CACHE_HOME", home.join(".cache"));
        let caches = if cfg!(target_os = "macos") {
            home.join("Library/Caches")
        } else if cfg!(windows) {
            host_dir("LOCALAPPDATA", home.join("AppData/Local"))
        } else {
            xdg.clone()
        };
        // Go's download cache already implements its file proxy protocol.
        // Never expose GOPATH, VCS checkouts or the user's GOENV.
        let gopath = env::var_os("GOPATH")
            .and_then(|p| env::split_paths(&p).find(|p| p.is_absolute()))
            .unwrap_or_else(|| home.join("go"));
        let modules = host_dir("GOMODCACHE", gopath.join("pkg/mod")).join("cache/download");
        let mut proxies = Vec::new();
        for source in self
            .cache
            .staged(Registry::Go, Path::new("go/modules/cache/download"))
            .into_iter()
            .chain(dependency_dir(&modules, self.root))
        {
            let url = url::Url::from_directory_path(&source)
                .map_err(|_| anyhow::anyhow!("invalid Go module directory"))?;
            proxies.push(url.to_string().replace(',', "%2C").replace('|', "%7C"));
            self.read.push(source);
        }
        if !proxies.is_empty() {
            self.vars.insert("GOPROXY".into(), proxies.join(",").into());
        }
        // Limit each mount to package data. In particular, never include
        // ~/.cargo/credentials.toml, ~/.npmrc, settings.xml or init scripts.
        let cargo = host_dir("CARGO_HOME", home.join(".cargo"));
        self.store(
            Registry::Cargo,
            "CARGO_HOME",
            "cargo",
            cargo,
            &["registry/cache", "registry/index"],
        )?;
        #[cfg(unix)]
        if self.tmp.join("cargo/registry").is_dir() {
            std::os::unix::fs::symlink(
                self.cache.path.join("cargo-src"),
                self.tmp.join("cargo/registry/src"),
            )?;
        }
        let npm = if cfg!(windows) {
            caches.join("npm-cache")
        } else {
            home.join(".npm")
        };
        self.store(
            Registry::Npm,
            "NPM_CONFIG_CACHE",
            "npm",
            host_dir("npm_config_cache", host_dir("NPM_CONFIG_CACHE", npm)),
            &["_cacache"],
        )?;
        let pnpm = if cfg!(target_os = "macos") {
            home.join("Library/pnpm")
        } else if cfg!(windows) {
            caches.join("pnpm")
        } else {
            host_dir("XDG_DATA_HOME", home.join(".local/share")).join("pnpm")
        };
        self.store(
            Registry::Npm,
            "npm_config_store_dir",
            "pnpm/store",
            host_dir(
                "npm_config_store_dir",
                host_dir("PNPM_HOME", pnpm).join("store"),
            ),
            &[""],
        )?;
        self.store(
            Registry::Npm,
            "YARN_CACHE_FOLDER",
            "yarn",
            host_dir("YARN_CACHE_FOLDER", caches.join("Yarn")),
            &[""],
        )?;
        self.store(
            Registry::Npm,
            "BUN_INSTALL_CACHE_DIR",
            "bun",
            host_dir("BUN_INSTALL_CACHE_DIR", home.join(".bun/install/cache")),
            &[""],
        )?;
        self.store(
            Registry::Python,
            "PIP_CACHE_DIR",
            "pip",
            host_dir("PIP_CACHE_DIR", caches.join("pip")),
            &["http", "http-v2", "wheels"],
        )?;
        let uv = host_dir("UV_CACHE_DIR", xdg.join("uv"));
        // uv versions its data directories independently of the CLI.
        let parts: Vec<String> = fs::read_dir(&uv)
            .into_iter()
            .flatten()
            .flatten()
            .filter_map(|e| e.file_name().into_string().ok())
            .filter(|n| {
                n.split_once("-v").is_some_and(|(name, version)| {
                    matches!(name, "archive" | "wheels" | "simple")
                        && !version.is_empty()
                        && version.bytes().all(|c| c.is_ascii_digit())
                })
            })
            .take(32)
            .collect();
        self.store(
            Registry::Python,
            "UV_CACHE_DIR",
            "uv",
            uv,
            &parts.iter().map(String::as_str).collect::<Vec<_>>(),
        )?;
        let pub_home = if cfg!(windows) {
            caches.join("Pub/Cache")
        } else {
            home.join(".pub-cache")
        };
        let pub_home = host_dir("PUB_CACHE", pub_home);
        self.store(
            Registry::Dart,
            "PUB_CACHE",
            "pub",
            pub_home.clone(),
            &["hosted", "hosted-hashes"],
        )?;
        if self.tmp.join("pub/hosted").is_symlink() {
            self.set("WORLDBASE_PUB_SOURCE", pub_home);
        }
        self.store(
            Registry::Nuget,
            "NUGET_PACKAGES",
            "nuget",
            host_dir("NUGET_PACKAGES", home.join(".nuget/packages")),
            &[""],
        )?;
        let gradle = host_dir("GRADLE_USER_HOME", home.join(".gradle"));
        #[cfg(unix)]
        self.gradle_wrapper(&gradle)?;
        if let Some(source) = dependency_dir(&gradle.join("caches/modules-2"), self.root) {
            self.set("GRADLE_RO_DEP_CACHE", source.parent().unwrap().to_owned());
            self.read.push(source);
        }
        if !self.updates.contains(&Registry::Maven) {
            self.link(
                &home.join(".m2/repository"),
                &self.tmp.join(".m2/repository"),
            )?;
        }
        for name in [
            ".ivy2/cache",
            ".cabal/packages",
            ".composer/cache/files",
            ".cache/composer/files",
            ".cache/pypoetry/artifacts",
            ".cache/yarn",
            ".yarn/berry/cache",
        ] {
            self.link(&home.join(name), &self.tmp.join(name))?;
        }
        Ok(())
    }
}

pub(super) fn configure(
    root: &Path,
    cwd: &Path,
    tmp: &Path,
    lease: &cache::Directory,
    profile: Profile,
    read: &mut Vec<PathBuf>,
    vars: &mut BTreeMap<OsString, OsString>,
) -> Result<()> {
    for (key, rel) in [
        ("GOMODCACHE", "go/modules"),
        ("GOCACHE", "go/build"),
        ("GOLANGCI_LINT_CACHE", "go/lint"),
        ("GRADLE_USER_HOME", "gradle"),
    ] {
        vars.insert(key.into(), lease.path.join(rel).into_os_string());
    }
    // New module directories should remain removable with the lease.
    vars.entry("GOFLAGS".into())
        .or_insert_with(|| "-modcacherw".into());
    vars.insert("npm_config_prefer_offline".into(), "true".into());
    if !matches!(profile, Profile::Dependencies(Registry::Npm)) {
        vars.insert("npm_config_fetch_retries".into(), "0".into());
    }
    if !matches!(profile, Profile::Dependencies(Registry::Cargo)) {
        vars.insert("CARGO_NET_OFFLINE".into(), "true".into());
    }
    if profile == Profile::ReadOnly || cache::source(root).is_some() {
        vars.insert(
            "CARGO_TARGET_DIR".into(),
            lease.path.join("cargo-target").into_os_string(),
        );
    }
    if let Some(home) = home() {
        let updates = lease.writable_stores(profile)?;
        let local_pub = cwd.join(".dart_tool/worldbase-pub");
        let persist_pub = updates.contains(&Registry::Dart)
            && profile.writable()
            && cwd.join("pubspec.yaml").is_file();
        Views {
            root,
            tmp,
            cache: lease,
            read,
            vars,
            updates,
        }
        .packages(&home)?;
        // Packages actually downloaded by Pub are *referenced*, not
        // copied, in .dart_tool/package_config.json. Keep them with that
        // project. Only the confined child creates or writes this path.
        if persist_pub
            || local_pub
                .canonicalize()
                .is_ok_and(|p| p == local_pub && p.is_dir())
        {
            vars.remove(OsStr::new("WORLDBASE_PUB_SOURCE"));
            vars.insert("PUB_CACHE".into(), local_pub.into_os_string());
        }
    }
    Ok(())
}
