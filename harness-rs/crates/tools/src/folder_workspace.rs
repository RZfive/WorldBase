use anyhow::{ensure, Result};
use std::path::{Path, PathBuf};
use worldbase_protocol::types::ChatRunContext;

/// Canonical directories selected for this run. These never include an
/// inferred parent, even when the user selects several sibling repositories.
#[derive(Clone, Debug)]
pub struct FolderWorkspace {
    pub primary: PathBuf,
    pub additional: Vec<PathBuf>,
}

impl From<PathBuf> for FolderWorkspace {
    fn from(primary: PathBuf) -> Self {
        Self {
            primary,
            additional: Vec::new(),
        }
    }
}

impl FolderWorkspace {
    /// The run entry point canonicalizes the roots before publishing the context.
    pub fn from_context(context: &ChatRunContext) -> Option<Self> {
        let primary = context
            .workspace_root
            .as_deref()
            .filter(|s| !s.trim().is_empty())?;
        Some(Self {
            primary: primary.into(),
            additional: context
                .additional_workspace_roots
                .iter()
                .map(PathBuf::from)
                .collect(),
        })
    }

    /// Resolve a tool argument and return both its owning root and its full
    /// path. Crossing from one selected folder to another requires an explicit
    /// absolute path. A relative path cannot silently switch repositories.
    pub fn resolve(&self, requested: &Path) -> Result<(&Path, PathBuf)> {
        let path = self.primary.join(requested);
        let resolved = resolve_existing_ancestor(&path)?;
        anyhow::ensure!(
            !worldbase_exec::sandbox::sensitive_path(&path)
                && !worldbase_exec::sandbox::sensitive_path(&resolved),
            "protected workspace path"
        );
        let root = if requested.is_absolute() {
            std::iter::once(&self.primary)
                .chain(&self.additional)
                .filter(|root| resolved.starts_with(root))
                .max_by_key(|root| root.components().count())
                .ok_or_else(|| anyhow::anyhow!("path escapes workspace"))?
        } else {
            ensure!(
                resolved.starts_with(&self.primary),
                "path escapes workspace"
            );
            &self.primary
        };
        // Deletes and atomic writes operate on the link itself. A symlink in
        // an unrelated directory pointing into a selected root is out of scope.
        if path.is_symlink() {
            let parent = path
                .parent()
                .ok_or_else(|| anyhow::anyhow!("invalid workspace path"))?;
            ensure!(
                parent.canonicalize()?.starts_with(root),
                "path escapes workspace"
            );
        }
        Ok((root, path))
    }
}

/// Resolve symlinks through the nearest existing ancestor so new files are
/// checked as strictly as existing files. Fail closed on dangling symlinks.
pub(super) fn resolve_existing_ancestor(path: &Path) -> Result<PathBuf> {
    let mut existing = path;
    let mut missing = Vec::new();
    while let Err(error) = existing.symlink_metadata() {
        if error.kind() != std::io::ErrorKind::NotFound {
            return Err(error.into());
        }
        let Some(name) = existing.file_name() else {
            anyhow::bail!("invalid workspace path")
        };
        missing.push(name);
        let Some(parent) = existing.parent() else {
            anyhow::bail!("invalid workspace path")
        };
        existing = parent;
    }
    let mut resolved = existing.canonicalize()?;
    resolved.extend(missing.into_iter().rev());
    Ok(resolved)
}
