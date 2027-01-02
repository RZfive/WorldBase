//! One owner for planning and applying, shared with explicit host plans.
//! The reservation holds no SQLite transaction while a model is running.
use super::{empty_memory_compaction_status, now_ts, Store};
use anyhow::{ensure, Result};
use std::collections::HashMap;
use std::sync::Arc;
use worldbase_privacy::{has_unresolved_mask, Redactor};
use worldbase_protocol::types::{
    MemoryCompactionPlan, MemoryCompactionResult, MemoryCompactionStatus, WorkspaceMemoryEntry,
};

pub struct MemoryCompactionJob {
    store: Arc<Store>,
    id: String,
}

// Scan the original fields before any truncation. A model must not get to
// delete a record just because its sensitive part was omitted from the prompt.
fn fields(entry: &WorkspaceMemoryEntry) -> impl Iterator<Item = &str> {
    std::iter::once(entry.id.as_str()).chain(fields_except_id(entry))
}

fn fields_except_id(entry: &WorkspaceMemoryEntry) -> impl Iterator<Item = &str> {
    [
        entry.scope_type.as_str(),
        &entry.scope_id,
        &entry.memory_type,
        &entry.title,
        &entry.summary,
        &entry.updated_at,
    ]
    .into_iter()
    .chain(entry.details.as_deref())
    .chain(entry.source_text.as_deref())
    .chain(entry.last_used_at.as_deref())
    .chain(entry.tags.iter().map(String::as_str))
}

fn unsafe_text(text: &str) -> bool {
    if has_unresolved_mask(text) {
        return true;
    }
    let mut mask = Redactor::default();
    mask.payload(&mut text.to_owned());
    mask.changed()
}

pub(super) fn sensitive_entry(entry: &WorkspaceMemoryEntry) -> bool {
    fields(entry).any(unsafe_text)
}

// Generated identifiers can randomly contain a phone-shaped digit run.
// Project recall still screens every other field and all nonstandard IDs.
// Compaction continues to check the complete original including the ID.
pub(super) fn sensitive_project_recall(entry: &WorkspaceMemoryEntry) -> bool {
    let generated = entry.id.strip_prefix("mem_").is_some_and(|s| {
        s.len() == 32
            && uuid::Uuid::parse_str(s).is_ok_and(|id| {
                id.get_version_num() == 4 && id.get_variant() == uuid::Variant::RFC4122
            })
    });
    (!generated && unsafe_text(&entry.id)) || fields_except_id(entry).any(unsafe_text)
}

impl Store {
    // The in-memory history also knows bare credentials without a label.
    // Snapshot it once per scan, never while holding a SQLite writer lock.
    pub(super) fn compaction_secrets(&self) -> Option<Redactor> {
        let known = self.redactions.lock().unwrap().known_secrets();
        let mut mask = Redactor::default();
        mask.begin_literal_pass(known).then_some(mask)
    }

    pub fn retain_compaction_candidates(&self, entries: &mut Vec<WorkspaceMemoryEntry>) {
        let mut known = self.compaction_secrets();
        entries.retain(|entry| {
            !Self::protected_from_model_compaction(entry)
                && !known
                    .as_mut()
                    .is_some_and(|mask| fields(entry).any(|text| mask.mask(&mut text.to_owned())))
        });
    }

    /// Check decoded model fields before trimming. The store repeats this
    /// check for the final plan, including plans supplied by an external host.
    pub fn validate_compaction_output(&self, plan: &MemoryCompactionPlan) -> Result<()> {
        let mut known = self.compaction_secrets();
        let mut invalid = |text: &str| {
            unsafe_text(text)
                || known
                    .as_mut()
                    .is_some_and(|mask| mask.mask(&mut text.to_owned()))
        };
        let merges = plan
            .merge_groups
            .iter()
            .map(|g| (&g.title, &g.summary, &g.details, &g.tags));
        let updates = plan
            .updates
            .iter()
            .map(|u| (&u.title, &u.summary, &u.details, &u.tags));
        for (title, summary, details, tags) in merges.chain(updates) {
            let rejected = [title, summary, details]
                .into_iter()
                .flatten()
                .chain(tags.iter().flatten())
                .any(|value| invalid(value));
            ensure!(!rejected, "unsafe memory compaction output");
        }
        Ok(())
    }

    pub(super) fn preflight_compaction(
        &self,
        plan: &MemoryCompactionPlan,
        entries: &HashMap<String, WorkspaceMemoryEntry>,
    ) -> Result<()> {
        self.validate_compaction_output(plan)?;
        // A host plan may refer to a record that was never shown to the
        // model, or one that has become sensitive while the model ran.
        if let Some(mut mask) = self.compaction_secrets() {
            for id in plan
                .delete_ids
                .iter()
                .chain(plan.merge_groups.iter().flat_map(|group| &group.ids))
                .chain(plan.updates.iter().map(|update| &update.id))
            {
                if let Some(entry) = entries.get(id.trim()) {
                    ensure!(
                        !fields(entry).any(|text| mask.mask(&mut text.to_owned())),
                        "protected memory in compaction plan"
                    );
                }
            }
        }
        Ok(())
    }

    pub(super) fn reserve_compaction(&self) -> Result<String> {
        let mut status = self.memory_compaction_status.lock().unwrap();
        ensure!(
            status.status != "running",
            "memory compaction already running"
        );
        let id = format!("memory_compact_{}", uuid::Uuid::new_v4().simple());
        *status = MemoryCompactionStatus {
            id: Some(id.clone()),
            status: "running".into(),
            stage: "scanning".into(),
            started_at: Some(now_ts()),
            ..empty_memory_compaction_status()
        };
        Ok(id)
    }

    pub fn begin_memory_compaction(self: &Arc<Self>) -> Result<MemoryCompactionJob> {
        Ok(MemoryCompactionJob {
            store: self.clone(),
            id: self.reserve_compaction()?,
        })
    }
}

impl MemoryCompactionJob {
    pub fn id(&self) -> &str {
        &self.id
    }

    pub fn progress(&self, scanned: usize, completed: usize, total: usize) {
        let mut status = self.store.memory_compaction_status.lock().unwrap();
        status.scanned = scanned as u32;
        status.stage = "planning".into();
        status.total_chunks = total as u32;
        status.completed_chunks = completed as u32;
        status.updated_at = now_ts();
    }

    pub fn apply(
        self,
        plan: &MemoryCompactionPlan,
        snapshot: &[WorkspaceMemoryEntry],
    ) -> Result<MemoryCompactionResult> {
        self.store.apply_reserved_compaction(plan, Some(snapshot))
    }
}

impl Drop for MemoryCompactionJob {
    fn drop(&mut self) {
        let mut status = self.store.memory_compaction_status.lock().unwrap();
        // A successful apply already published the result. A future may also
        // be dropped when the host stops, or the model may fail before apply.
        if status.status == "running" && status.id.as_deref() == Some(&self.id) {
            status.status = "failed".into();
            status.stage = "failed".into();
            status.updated_at = now_ts();
            status.finished_at = Some(now_ts());
            status.error = Some("memory planning did not complete".into());
        }
    }
}
