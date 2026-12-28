//! Runtime boundary used by the canonical `spawn_subagents` tool.
//!
//! The tools crate owns request normalization and response formatting. Core
//! injects a per-run implementation that owns agent creation, cancellation,
//! progress forwarding, nesting limits, and isolated conversation state.

use anyhow::Result;
use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use worldbase_protocol::event::ReviewDecision;

/// Optional brief for a managed assignment. The runtime, not the model, owns
/// the stream, workspace, session binding, reviewer and retry counter.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct AssignmentBrief {
    #[serde(default)]
    pub scope: String,
    #[serde(default)]
    pub acceptance: String,
    #[serde(default)]
    pub executor: Option<String>,
    #[serde(default)]
    pub materials: Vec<String>,
    #[serde(default)]
    pub proposal: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TaskReview {
    pub task_id: String,
    pub decision: ReviewDecision,
    pub evidence: String,
    /// Only for a preflight that explicitly offered a smaller selection.
    #[serde(default)]
    pub materials: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubagentTaskRequest {
    pub description: String,
    pub prompt: String,
    #[serde(flatten)]
    pub brief: AssignmentBrief,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allowed_tools: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub denied_tools: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub system_prompt_sections: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubagentRunRequest {
    /// Parent stream used by core to route progress and cancellation.
    pub parent_stream_id: String,
    /// The originating tool call, independent of same-named siblings.
    pub call_id: String,
    pub tasks: Vec<SubagentTaskRequest>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SubagentTaskStatus {
    Handoff,
    Completed,
    Failed,
    Cancelled,
}

impl SubagentTaskStatus {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Handoff => "handoff",
            Self::Completed => "completed",
            Self::Failed => "failed",
            Self::Cancelled => "cancelled",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubagentTokenUsage {
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub total_cost: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubagentTaskResult {
    pub description: String,
    #[serde(default)]
    pub result: String,
    pub status: SubagentTaskStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub token_usage: Option<SubagentTokenUsage>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubagentRunResponse {
    #[serde(default)]
    pub results: Vec<SubagentTaskResult>,
}

#[async_trait]
pub trait SubagentRuntime: Send + Sync {
    /// Run all requested tasks concurrently and preserve request order in the
    /// returned results. Task failures belong in `SubagentTaskResult`; return
    /// an error only when the batch itself could not run.
    async fn run_parallel(&self, request: SubagentRunRequest) -> Result<SubagentRunResponse>;

    /// Read a page from this parent's own submission without executing or
    /// reviewing the assignment. A task ID is never a filesystem path.
    fn result_page(
        &self,
        _parent_stream_id: &str,
        _task_id: &str,
        _offset: usize,
    ) -> Result<serde_json::Value> {
        anyhow::bail!("This runtime does not retain subagent submissions.")
    }

    /// Validate a whole batch before changing any decisions. Only assignments
    /// returned for rework yield a new execution result.
    async fn review(
        &self,
        parent_stream_id: &str,
        reviews: Vec<TaskReview>,
    ) -> Result<SubagentRunResponse>;
}
