use super::{parse_markdown_skill, supported_skill_file, SkillDescriptor, SkillRegistry};
use anyhow::{ensure, Result};
use serde::Deserialize;
use std::fs;
use std::path::{Component, Path, PathBuf};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ElectronMeta {
    #[serde(default)]
    id: String,
    name: String,
    #[serde(default)]
    description: String,
    #[serde(default)]
    content: String,
    #[serde(default)]
    tools: Vec<String>,
    entry_file: Option<PathBuf>,
}

pub(super) struct Installation {
    pub source: PathBuf,
    pub skill: SkillDescriptor,
}

impl Installation {
    pub fn id(&self) -> &str {
        let id = if self.source == Path::new(&self.skill.path) {
            self.source.file_stem()
        } else {
            self.source.file_name()
        };
        id.and_then(|s| s.to_str()).unwrap_or_default()
    }

    pub fn load(path: &Path) -> Result<Option<Self>> {
        let file_type = fs::symlink_metadata(path)?.file_type();
        let skill = if file_type.is_file() && supported_skill_file(path) {
            SkillRegistry::load_one(path)?
        } else if file_type.is_dir() {
            let name = path.file_name().unwrap_or_default().to_string_lossy();
            // Native sidecars and in-progress imports must never appear as skills.
            if name.starts_with('.') || name.ends_with(".files") {
                return Ok(None);
            }
            if let Some(entry) = skill_markdown(path) {
                SkillRegistry::load_one(&entry)?
            } else if regular_file(&path.join("meta.json")) && directory(&path.join("files")) {
                load_electron_package(path)?
            } else {
                return Ok(None);
            }
        } else {
            return Ok(None);
        };
        Ok(Some(Self {
            source: path.to_owned(),
            skill,
        }))
    }

    /// Only remove app-owned installations. A standalone SKILL.md directory
    /// can contain user files unrelated to the skill.
    pub fn delete(self) -> Result<bool> {
        if self.source == Path::new(&self.skill.path) {
            let sidecar = self.source.with_extension("files");
            let native_id = self.id().rsplit_once('_').is_some_and(|(_, suffix)| {
                suffix.len() == 8 && suffix.bytes().all(|b| b.is_ascii_hexdigit())
            });
            fs::remove_file(&self.source)?;
            if native_id
                && self.source.extension().is_some_and(|ext| ext == "yaml")
                && directory(&sidecar)
            {
                fs::remove_dir_all(sidecar)?;
            }
            return Ok(true);
        }
        let meta = self.source.join("meta.json");
        if !self.id().starts_with("skill_")
            || !regular_file(&meta)
            || !(Path::new(&self.skill.path).starts_with(self.source.join("files"))
                || Path::new(&self.skill.path) == meta)
        {
            return Ok(false);
        }
        let metadata: ElectronMeta = serde_json::from_slice(&fs::read(&meta)?)?;
        if metadata.id != self.id() {
            return Ok(false);
        }
        fs::remove_dir_all(self.source.join("files"))?;
        fs::remove_file(meta)?;
        // Preserve any unrelated files a user added next to the installation.
        let _ = fs::remove_dir(self.source);
        Ok(true)
    }
}

fn regular_file(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|m| m.is_file())
}

fn directory(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|m| m.is_dir())
}

fn skill_markdown(dir: &Path) -> Option<PathBuf> {
    fs::read_dir(dir)
        .ok()?
        .flatten()
        .filter(|entry| {
            entry.file_name().eq_ignore_ascii_case("SKILL.md")
                && entry.file_type().is_ok_and(|kind| kind.is_file())
        })
        .map(|entry| entry.path())
        .min()
}

/// Older ZIP imports retained one or more wrapper directories. Search only
/// installed package trees, never the workspace or a symlink target.
fn legacy_entry(root: &Path) -> Option<PathBuf> {
    let mut dirs = std::collections::VecDeque::from([root.to_owned()]);
    while let Some(dir) = dirs.pop_front() {
        if let Some(entry) = skill_markdown(&dir) {
            return Some(entry);
        }
        if let Ok(children) = fs::read_dir(dir) {
            let mut children: Vec<_> = children
                .flatten()
                .filter(|entry| entry.file_type().is_ok_and(|ty| ty.is_dir()))
                .map(|entry| entry.path())
                .collect();
            children.sort();
            dirs.extend(children);
        }
    }
    None
}

pub(super) fn native_files_dir(path: &Path) -> Option<PathBuf> {
    let files = path.with_extension("files");
    if !directory(&files) {
        return None;
    }
    Some(
        legacy_entry(&files)
            .and_then(|path| path.parent().map(Path::to_owned))
            .unwrap_or(files),
    )
}

fn load_electron_package(root: &Path) -> Result<SkillDescriptor> {
    let manifest = root.join("meta.json");
    let meta: ElectronMeta = serde_json::from_slice(&fs::read(&manifest)?)?;
    ensure!(
        meta.id.is_empty() || root.file_name().is_some_and(|id| id == meta.id.as_str()),
        "skill ID does not match installation"
    );
    let files = root.join("files");
    let mut skill = if let Some(relative) = meta.entry_file {
        // Do not trust a path read from a workspace's meta.json. Reject
        // traversal and symlinks in every component, including intermediates.
        let mut path = files;
        for component in relative.components() {
            ensure!(
                matches!(component, Component::Normal(_)),
                "invalid skill entry"
            );
            path.push(component);
            ensure!(
                !fs::symlink_metadata(&path)?.is_symlink(),
                "linked skill entry"
            );
        }
        ensure!(
            regular_file(&path)
                && (supported_skill_file(&path)
                    || path
                        .extension()
                        .is_some_and(|ext| ext.eq_ignore_ascii_case("txt"))),
            "invalid skill entry"
        );
        SkillRegistry::load_one(&path)?
    } else if let Some(entry) = legacy_entry(&files) {
        // The legacy importer could cache README.md ahead of SKILL.md.
        // Use the actual entry, including its own frontmatter, in that case.
        let raw = fs::read_to_string(&entry)?;
        let parsed = parse_markdown_skill(&raw, &entry)?;
        if raw != meta.content {
            return Ok(parsed);
        }
        parsed
    } else {
        ensure!(!meta.content.trim().is_empty(), "empty skill content");
        parse_markdown_skill(&meta.content, &manifest)?
    };
    if !meta.name.trim().is_empty() {
        skill.name = meta.name;
    }
    if !meta.description.trim().is_empty() {
        skill.description = meta.description;
    }
    if skill.allowed_tools.is_empty() {
        skill.allowed_tools = meta.tools;
    }
    Ok(skill)
}
