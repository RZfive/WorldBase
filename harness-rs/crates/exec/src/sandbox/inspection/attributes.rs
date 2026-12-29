//! Git attributes only. The guest cannot even stat .git/config on Seatbelt,
//! and MXC may mask the entire directory. Neither backend needs a new grant.
//! Render fixed fields from lstat data, never open the config or copy links.
use super::*;
use std::{ffi::CStr, fs::Metadata, io::Write, mem::MaybeUninit, os::unix::fs::MetadataExt};

#[derive(Clone, Copy, Eq, Ord, PartialEq, PartialOrd)]
pub(super) enum Report {
    Names,
    All,
    Long,
    LongAll,
    Config,
}

impl Report {
    pub(super) fn parse(part: &str) -> Option<Self> {
        if let Some(rest) = part.strip_prefix("ls ") {
            let args = query::words(rest)?;
            let (path, options) = args.split_last()?;
            if !matches!(*path, ".git" | ".git/") {
                return None;
            }
            return match options {
                [] | ["-1"] => Some(Self::Names),
                ["-a"] => Some(Self::All),
                ["-l"] => Some(Self::Long),
                ["-la" | "-al"] => Some(Self::LongAll),
                _ => None,
            };
        }
        // A single literal format. No arbitrary options, paths, formats or
        // dereferencing stat variants. BSD and GNU use different switches.
        match part {
            #[cfg(target_os = "macos")]
            r#"stat -f "%Sp %Su %Sg %N" .git/config"# | "stat -f '%Sp %Su %Sg %N' .git/config" => {
                Some(Self::Config)
            }
            #[cfg(target_os = "linux")]
            r#"stat -c "%A %U %G %n" .git/config"# | "stat -c '%A %U %G %n' .git/config" => {
                Some(Self::Config)
            }
            _ => None,
        }
    }

    pub(super) fn filename(self) -> &'static str {
        match self {
            Self::Names => "git-names",
            Self::All => "git-all",
            Self::Long => "git-long",
            Self::LongAll => "git-long-all",
            Self::Config => "git-config-attributes",
        }
    }

    fn entries(self, root: &Path) -> Result<BTreeMap<String, Metadata>> {
        let git = root.join(".git");
        let dir = git.symlink_metadata()?;
        ensure!(
            dir.is_dir() && git.canonicalize()? == git,
            "untrusted Git directory"
        );
        let mut entries = BTreeMap::new();
        if self == Self::Config {
            let meta = git.join("config").symlink_metadata()?;
            ensure!(meta.is_file() && meta.nlink() == 1, "untrusted Git config");
            entries.insert(".git/config".to_owned(), meta);
        } else {
            let all = matches!(self, Self::All | Self::LongAll);
            if all {
                entries.insert(".".to_owned(), dir.clone());
                entries.insert("..".to_owned(), root.symlink_metadata()?);
            }
            for (i, entry) in fs::read_dir(&git)?.enumerate() {
                ensure!(i < 256, "too many Git directory entries");
                let entry = entry?;
                let name = entry
                    .file_name()
                    .into_string()
                    .ok()
                    .context("non-Unicode Git entry")?;
                ensure!(
                    name.len() <= 255 && !name.chars().any(char::is_control),
                    "invalid Git entry"
                );
                if !all && name.starts_with('.') {
                    continue;
                }
                // DirEntry::metadata does not follow symbolic links.
                let meta = entry.metadata()?;
                ensure!(
                    meta.is_dir() || (meta.is_file() && meta.nlink() == 1),
                    "unsupported Git entry"
                );
                entries.insert(name, meta);
            }
        }
        let current = git.symlink_metadata()?;
        ensure!(
            (current.dev(), current.ino()) == (dir.dev(), dir.ino()) && git.canonicalize()? == git,
            "Git directory changed during inspection"
        );
        Ok(entries)
    }

    pub(super) fn validate(self, root: &Path) -> Result<()> {
        self.entries(root).map(drop)
    }

    pub(super) fn stage(self, root: &Path, scratch: &Path) -> Result<()> {
        let entries = self.entries(root)?;
        let mut out = fs::File::create_new(scratch.join(self.filename()))?;
        let mut users = BTreeMap::new();
        let mut groups = BTreeMap::new();
        if matches!(self, Self::Long | Self::LongAll) {
            let blocks = entries
                .values()
                .map(|m| u128::from(m.blocks()))
                .sum::<u128>();
            let total = if cfg!(target_os = "linux") {
                blocks.div_ceil(2)
            } else {
                blocks
            };
            writeln!(out, "total {total}")?;
        }
        for (name, meta) in entries {
            if matches!(self, Self::Names | Self::All) {
                writeln!(out, "{name}")?;
                continue;
            }
            let user = users
                .entry(meta.uid())
                .or_insert_with(|| account(meta.uid(), false));
            let group = groups
                .entry(meta.gid())
                .or_insert_with(|| account(meta.gid(), true));
            let mode = mode(&meta);
            if self == Self::Config {
                writeln!(out, "{mode} {user} {group} {name}")?;
            } else {
                writeln!(
                    out,
                    "{mode} {} {user} {group} {} {} {name}",
                    meta.nlink(),
                    meta.len(),
                    modified(&meta)
                )?;
            }
        }
        Ok(())
    }
}

fn mode(meta: &Metadata) -> String {
    let bits = meta.mode();
    let mut mode = String::from(if meta.is_dir() { "d" } else { "-" });
    for (shift, special, marker) in [(6, 0o4000, 's'), (3, 0o2000, 's'), (0, 0o1000, 't')] {
        let permissions = bits >> shift;
        mode.push(if permissions & 4 != 0 { 'r' } else { '-' });
        mode.push(if permissions & 2 != 0 { 'w' } else { '-' });
        mode.push(match (bits & special != 0, permissions & 1 != 0) {
            (true, true) => marker,
            (true, false) => marker.to_ascii_uppercase(),
            (false, true) => 'x',
            (false, false) => '-',
        });
    }
    mode
}

fn account(id: u32, group: bool) -> String {
    let mut buf = [0; 8192];
    // SAFETY: the reentrant calls write to a live local struct and buffer.
    // Only dereference a successful result, and copy the name before return.
    unsafe {
        let name = if group {
            let mut entry = MaybeUninit::uninit();
            let mut result = std::ptr::null_mut();
            if libc::getgrgid_r(
                id,
                entry.as_mut_ptr(),
                buf.as_mut_ptr(),
                buf.len(),
                &mut result,
            ) != 0
                || result.is_null()
            {
                return id.to_string();
            }
            (*result).gr_name
        } else {
            let mut entry = MaybeUninit::uninit();
            let mut result = std::ptr::null_mut();
            if libc::getpwuid_r(
                id,
                entry.as_mut_ptr(),
                buf.as_mut_ptr(),
                buf.len(),
                &mut result,
            ) != 0
                || result.is_null()
            {
                return id.to_string();
            }
            (*result).pw_name
        };
        if !name.is_null() {
            if let Ok(name) = CStr::from_ptr(name).to_str() {
                if name.len() <= 255 && !name.chars().any(char::is_control) {
                    return name.to_owned();
                }
            }
        }
    }
    id.to_string()
}

fn modified(meta: &Metadata) -> String {
    let seconds = meta.mtime() as libc::time_t;
    let mut time = MaybeUninit::uninit();
    // SAFETY: localtime_r fills exactly one caller-provided tm on success.
    unsafe {
        if libc::localtime_r(&seconds, time.as_mut_ptr()).is_null() {
            return seconds.to_string();
        }
        let time = time.assume_init();
        format!(
            "{:04}-{:02}-{:02} {:02}:{:02}",
            i64::from(time.tm_year) + 1900,
            time.tm_mon + 1,
            time.tm_mday,
            time.tm_hour,
            time.tm_min
        )
    }
}
