//! One owner for planning and applying, shared with explicit host plans.
//! The reservation holds no SQLite transaction while a model is running.
use super::{empty_memory_compaction_status, now_ts, Store};
use anyhow::{ensure, Result};
use std::sync::Arc;
use worldbase_protocol::types::{
    MemoryCompactionPlan, MemoryCompactionResult, MemoryCompactionStatus, WorkspaceMemoryEntry,
};

pub struct MemoryCompactionJob {
    store: Arc<Store>,
    id: String,
}

impl Store {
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
