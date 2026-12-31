//! 流式事件帧：带 seq 的事件通知，支持断线重连按 afterSeq 续传。

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::VecDeque;

/// 事件通知 method 名。
pub const EVENT_METHOD: &str = "event";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SubagentStatus {
    Queued,
    Running,
    Reviewing,
    Handoff,
    Completed,
    Failed,
    Cancelled,
}

/// A single DELTA on an otherwise replayable progress snapshot. Never includes
/// raw command output, file bodies, tool arguments, or private reasoning.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubagentStep {
    pub call_id: String,
    pub name: String,
    pub state: StepState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub artifact: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum StepState {
    Started,
    Succeeded,
    Failed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ReviewDecision {
    Accept,
    Retry,
    Unverified,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubagentReview {
    /// Set by the runtime, never supplied by the author of the decision.
    pub reviewer: String,
    pub decision: ReviewDecision,
    pub evidence: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubagentAssignment {
    /// Stable across retries. The actual task_id is unique for each attempt.
    pub id: String,
    pub attempt: u8,
    pub executor: String,
    pub scope: String,
    pub acceptance: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub materials: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub review: Option<SubagentReview>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum TodoStatus {
    #[serde(rename = "not-started")]
    NotStarted,
    #[serde(rename = "in-progress")]
    InProgress,
    #[serde(rename = "completed")]
    Completed,
}

/// One row of a run's `manage_todo_list` working list.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TodoItem {
    pub id: i64,
    pub title: String,
    pub status: TodoStatus,
}

/// A replayable snapshot for the parent. Private reasoning, raw arguments and
/// tool output stay on the child's own stream; the assigned prompt and a
/// compact argument-derived tool target are exposed for the task detail view.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubagentProgress {
    pub task_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_task_id: Option<String>,
    pub index: usize,
    pub description: String,
    pub status: SubagentStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub assignment: Option<SubagentAssignment>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub step: Option<SubagentStep>,
    /// Refines a live status without changing the transport lifecycle.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub phase: Option<SubagentPhase>,
    pub elapsed_ms: u64,
    pub tool_count: u32,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub total_cost: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prompt: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_summary: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub instruction: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SubagentPhase {
    WaitingChildren,
    ReviewingApproval,
    ReviewApproved,
    Preparing,
    AwaitingApproval,
    Checking,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EventFrame {
    /// 流 id（chat 流 / 群组会话 / scheduler 运行等共享同一帧格式）。
    pub stream_id: String,
    /// 流内单调递增序号，从 0 开始；宿主据此续传与排序。
    pub seq: u64,
    /// 发出时间（RFC3339）。
    pub ts: String,
    #[serde(flatten)]
    pub kind: EventKind,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum EventKind {
    /// 流开始。
    Start {
        model: String,
    },
    /// 用户消息已落库。
    UserMessage {
        content: String,
    },
    /// A mid-run user message was committed, after any preceding tool results.
    Steered {
        content: String,
    },
    SubagentUpdate {
        call_id: String,
        task: Box<SubagentProgress>,
    },
    /// A delegated agent replaced its working todo list. Published on the
    /// parent stream so hosts can keep their external todo view in sync.
    SubagentTodoUpdate {
        call_id: String,
        task_id: String,
        items: Vec<TodoItem>,
    },
    /// A delegated agent completed a coding or file-write tool call whose
    /// result carries the before/after change. Forwarded from the child's
    /// private stream so the parent hosts can include it in the code diff.
    SubagentCodingResult {
        call_id: String,
        task_id: String,
        name: String,
        content: String,
    },
    /// 文本增量。
    Delta {
        text: String,
    },
    /// Provider reasoning/thinking content. Kept separate from assistant text
    /// so it is never persisted as the answer or replayed as user-visible text.
    ThinkingDelta {
        text: String,
    },
    /// The gateway rejected persistent reasoning before the first response.
    /// This run will continue with the same model at fixed reasoning effort.
    ReasoningFallback,
    /// A pre-stream rejection declared the smaller limit for the selected model.
    ContextLimit {
        tokens: usize,
    },
    /// Reset the in-progress assistant rendering state.
    ///
    /// Node emits this event before retrying an interrupted provider stream so
    /// hosts can discard partial tokens/thinking from the failed attempt while
    /// retaining the conversation and tool history checkpoint.
    Reset,
    /// 发起工具调用。
    ToolCall {
        call_id: String,
        name: String,
        args: Value,
    },
    /// 工具执行完成。
    ToolResult {
        call_id: String,
        name: String,
        content: String,
        is_error: bool,
        /// Host-only provenance for metric observations, outside provider data.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        application_read: bool,
        /// Opaque local image cache ID for Electron. Never part of model history.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        preview_id: Option<String>,
    },
    /// 权限询问（宿主需以 chat.respond 应答）。
    PermissionRequest {
        request_id: String,
        tool_name: String,
        args_summary: String,
        /// Managed requests can receive status updates under the same ID.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        managed: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        review_status: Option<String>,
        /// A non-sensitive reason code for a review-mode handoff. Omitted
        /// while the model is working and for legacy/manual-only sessions.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        review_reason: Option<String>,
        /// Windows administrator requests must be answered by a person, even
        /// when the host handles an unmanaged request in automatic mode.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        windows_elevation: bool,
    },
    PermissionResolved {
        request_id: String,
        approved: bool,
    },
    /// Local decision metadata. Never contains a command, path, intent or
    /// model response. Review usage is already billed through Usage.
    ApprovalAudit {
        tool_name: String,
        source: String,
        reason: String,
        duration_ms: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        input_tokens: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        output_tokens: Option<u64>,
    },
    /// 本轮完整助手消息。`content` 是可检索文本视图，`parts` 保留图片输出
    /// 以及 Anthropic continuation 所需的 provider-private thinking blocks。
    AssistantMessage {
        content: String,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        parts: Vec<crate::types::ChatContentPart>,
    },
    /// 群组：成员发言。
    GroupMessage {
        member: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        agent_id: Option<String>,
        round: u32,
        content: String,
    },
    GroupMemberFailed {
        agent_id: String,
        message: String,
    },
    /// 群组：黑板更新。`update` is present for a first-class collaboration
    /// tool write and absent for a legacy/full-board refresh.
    BoardUpdate {
        board: crate::types::GroupBoard,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        update: Option<crate::types::GroupBoardUpdate>,
    },
    /// 群组：成员之间的同步咨询状态。
    GroupPeerMessage {
        message: crate::types::GroupPeerMessage,
    },
    /// 群组：成员直接发给最终用户的回复。
    GroupDirectReply {
        reply: crate::types::GroupDirectReply,
    },
    /// 图像生成完成（携带条目）。
    ImageReady {
        entry: crate::types::ImageEntry,
    },
    /// One completed model request's usage and the current run totals. Hosts
    /// use this to update their own usage stores and live cost display.
    Usage {
        provider_id: Option<String>,
        provider_name: String,
        model: String,
        input_tokens: u64,
        output_tokens: u64,
        cache_read_tokens: u64,
        cache_creation_tokens: u64,
        #[serde(default)]
        input_includes_cache_read: bool,
        cost: f64,
        total_cost: f64,
        total_input_tokens: u64,
        total_output_tokens: u64,
    },
    /// 宿主反向请求（宿主必须以 host.respond 应答）。
    HostRequest {
        request_id: String,
        request_kind: String,
        payload: serde_json::Value,
    },
    /// 通知类（后台任务、scheduler 触发等）。
    Notice {
        text: String,
    },
    /// Something a part of the harness that is not a chat stream tells the
    /// host, which nobody answers: for example that the online groups
    /// changed. `event` names it and `payload` is the event's own.
    HostEvent {
        event: String,
        payload: serde_json::Value,
    },
    /// 流正常结束。
    Done {
        stop_reason: String,
    },
    /// 流失败。
    Error {
        message: String,
    },
}

impl EventKind {
    pub fn type_name(&self) -> &'static str {
        match self {
            EventKind::Start { .. } => "start",
            EventKind::UserMessage { .. } => "user_message",
            EventKind::Steered { .. } => "steered",
            EventKind::SubagentUpdate { .. } => "subagent_update",
            EventKind::SubagentTodoUpdate { .. } => "subagent_todo_update",
            EventKind::SubagentCodingResult { .. } => "subagent_coding_result",
            EventKind::Delta { .. } => "delta",
            EventKind::ThinkingDelta { .. } => "thinking_delta",
            EventKind::ReasoningFallback => "reasoning_fallback",
            EventKind::ContextLimit { .. } => "context_limit",
            EventKind::Reset => "reset",
            EventKind::ToolCall { .. } => "tool_call",
            EventKind::ToolResult { .. } => "tool_result",
            EventKind::PermissionRequest { .. } => "permission_request",
            EventKind::PermissionResolved { .. } => "permission_resolved",
            EventKind::ApprovalAudit { .. } => "approval_audit",
            EventKind::AssistantMessage { .. } => "assistant_message",
            EventKind::GroupMessage { .. } => "group_message",
            EventKind::GroupMemberFailed { .. } => "group_member_failed",
            EventKind::BoardUpdate { .. } => "board_update",
            EventKind::GroupPeerMessage { .. } => "group_peer_message",
            EventKind::GroupDirectReply { .. } => "group_direct_reply",
            EventKind::ImageReady { .. } => "image_ready",
            EventKind::Usage { .. } => "usage",
            EventKind::HostRequest { .. } => "host_request",
            EventKind::Notice { .. } => "notice",
            EventKind::HostEvent { .. } => "host_event",
            EventKind::Done { .. } => "done",
            EventKind::Error { .. } => "error",
        }
    }
}

/// Memory bound for one stream. Ordinary chat keeps a bounded replay window;
/// group, Studio and other ephemeral streams are live-only and use a smaller window.
pub const MAX_REPLAY_EVENTS: usize = 2_048;
pub const MAX_REPLAY_BYTES: usize = 8 * 1024 * 1024;
pub const MAX_LIVE_EVENTS: usize = 256;
pub const MAX_LIVE_BYTES: usize = 2 * 1024 * 1024;
/// Each live stream allocates this many slots in its broadcast ring up front.
/// Long desktop sessions create a stream per chat turn, so this is paid for
/// every retained stream and must stay small; lagging subscribers recover
/// through `EventBuffer::after` replay.
pub const BROADCAST_CAPACITY: usize = 256;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum EventRetention {
    #[default]
    Live,
    Replay,
}

struct BufferedFrame {
    frame: EventFrame,
    bytes: usize,
}

fn event_frame_bytes(frame: &EventFrame) -> usize {
    // Count serialized bytes without allocating another copy of a potentially
    // multi-megabyte tool result or image just to decide whether to retain it.
    #[derive(Default)]
    struct ByteCount(usize);
    impl std::io::Write for ByteCount {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            self.0 = self.0.saturating_add(bytes.len());
            Ok(bytes.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    let mut count = ByteCount::default();
    serde_json::to_writer(&mut count, frame)
        .map(|_| count.0)
        .unwrap_or(MAX_REPLAY_BYTES + 1)
}

/// Ordered event log with a bounded replay window for chats and a smaller
/// bounded window for live-only streams.
#[derive(Default)]
pub struct EventBuffer {
    frames: VecDeque<BufferedFrame>,
    next_seq: u64,
    total_bytes: usize,
    retention: EventRetention,
}

impl EventBuffer {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn for_chat() -> Self {
        Self {
            retention: EventRetention::Replay,
            ..Self::default()
        }
    }

    /// Monotonically increasing sequence number, even after bounded eviction.
    pub fn next_seq(&self) -> u64 {
        self.next_seq
    }

    /// Append an event using the capacity policy for this stream.
    pub fn push(&mut self, stream_id: &str, kind: EventKind) -> u64 {
        let seq = self.next_seq;
        self.next_seq += 1;
        self.push_frame(EventFrame {
            stream_id: stream_id.to_owned(),
            seq,
            ts: now_rfc3339(),
            kind,
        });
        seq
    }

    /// Append an already-built event, then evict the oldest frames until both
    /// this stream's frame and byte budgets are respected.
    pub fn push_frame(&mut self, frame: EventFrame) {
        let bytes = event_frame_bytes(&frame);
        self.frames.push_back(BufferedFrame { frame, bytes });
        self.total_bytes = self.total_bytes.saturating_add(bytes);
        let (max_events, max_bytes) = match self.retention {
            EventRetention::Replay => (MAX_REPLAY_EVENTS, MAX_REPLAY_BYTES),
            EventRetention::Live => (MAX_LIVE_EVENTS, MAX_LIVE_BYTES),
        };
        while self.frames.len() > max_events || self.total_bytes > max_bytes {
            if !self.evict_oldest() {
                break;
            }
        }
    }

    fn evict_oldest(&mut self) -> bool {
        let Some(oldest) = self.frames.pop_front() else {
            return false;
        };
        self.total_bytes = self.total_bytes.saturating_sub(oldest.bytes);
        true
    }

    /// afterSeq 之后的保留事件；evicted history cannot be replayed.
    pub fn after(&self, after_seq: i64) -> Vec<EventFrame> {
        self.frames
            .iter()
            .filter(|entry| (entry.frame.seq as i64) > after_seq)
            .map(|entry| entry.frame.clone())
            .collect()
    }

    pub fn len(&self) -> usize {
        self.frames.len()
    }

    pub fn is_empty(&self) -> bool {
        self.frames.is_empty()
    }

    pub fn bytes(&self) -> usize {
        self.total_bytes
    }

    /// Account for reserved slots as well as payloads. Small token deltas can
    /// otherwise cost much more in the deque than their serialized size.
    pub fn retained_bytes(&self) -> usize {
        self.total_bytes
            .saturating_add(self.frames.capacity() * std::mem::size_of::<BufferedFrame>())
    }
}

/// 单流事件订阅者：可复播 + 增量。core 的事件总线按 stream_id 维护。
pub struct StreamChannel {
    pub buffer: tokio::sync::Mutex<EventBuffer>,
    pub tx: tokio::sync::broadcast::Sender<EventFrame>,
    last_activity: std::sync::atomic::AtomicU64,
}

impl StreamChannel {
    pub fn new() -> Self {
        Self::with_retention(EventRetention::Live)
    }

    pub fn for_chat() -> Self {
        Self::with_retention(EventRetention::Replay)
    }

    fn with_retention(retention: EventRetention) -> Self {
        let (tx, _rx) = tokio::sync::broadcast::channel(BROADCAST_CAPACITY);
        Self {
            buffer: tokio::sync::Mutex::new(match retention {
                EventRetention::Replay => EventBuffer::for_chat(),
                EventRetention::Live => EventBuffer::new(),
            }),
            tx,
            last_activity: std::sync::atomic::AtomicU64::new(0),
        }
    }

    pub fn touch(&self) {
        self.last_activity
            .store(now_millis(), std::sync::atomic::Ordering::Relaxed);
    }

    pub fn last_activity(&self) -> u64 {
        self.last_activity
            .load(std::sync::atomic::Ordering::Relaxed)
    }

    pub async fn publish(&self, stream_id: &str, kind: EventKind) -> u64 {
        self.touch();
        let mut buf = self.buffer.lock().await;
        // Most desktop streams only have the global Hub subscriber. Avoid a
        // second payload clone and timestamp for an unused local broadcast.
        if self.tx.receiver_count() == 0 {
            return buf.push(stream_id, kind);
        }
        let seq = buf.push(stream_id, kind.clone());
        let _ = self.tx.send(EventFrame {
            stream_id: stream_id.into(),
            seq,
            ts: now_rfc3339(),
            kind,
        });
        seq
    }

    pub async fn replay(&self, after_seq: i64) -> Vec<EventFrame> {
        self.touch();
        self.buffer.lock().await.after(after_seq)
    }

    /// Snapshot the newest event currently buffered by this stream. A caller
    /// can subscribe before starting a nested run and then replay only frames
    /// produced by that run, even when several runs intentionally share one
    /// parent stream (native group deliberation).
    pub async fn latest_seq(&self) -> i64 {
        self.touch();
        let buffer = self.buffer.lock().await;
        buffer.next_seq as i64 - 1
    }
}

fn now_millis() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis().min(u64::MAX as u128) as u64)
        .unwrap_or(0)
}

impl Default for StreamChannel {
    fn default() -> Self {
        Self::new()
    }
}


pub fn now_rfc3339() -> String {
    // 避免在 protocol 引入 chrono：用 std 时间手工格式化 RFC3339 (UTC)。
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    format_utc_secs(secs)
}

pub fn format_utc_secs(secs: u64) -> String {
    // 简单的 UTC 格式化，避免 protocol 依赖 chrono。
    let days = secs / 86_400;
    let rem = secs % 86_400;
    let (h, m, s) = (rem / 3600, (rem % 3600) / 60, rem % 60);
    let (y, mo, d) = civil_from_days(days as i64);
    format!("{y:04}-{mo:02}-{d:02}T{h:02}:{m:02}:{s:02}Z")
}

// Howard Hinnant civil_from_days 算法。
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn permission_updates_keep_legacy_request_shape() {
        let mut wire = serde_json::json!({
            "kind": "permission_request",
            "requestId": "request",
            "toolName": "doc_write",
            "argsSummary": "path=notes.md"
        });
        let event: EventKind = serde_json::from_value(wire.clone()).unwrap();
        assert!(matches!(
            event,
            EventKind::PermissionRequest {
                managed: false,
                review_status: None,
                ..
            }
        ));
        assert_eq!(serde_json::to_value(event).unwrap(), wire);

        wire["managed"] = Value::Bool(true);
        wire["reviewStatus"] = Value::String("reviewing".into());
        let event: EventKind = serde_json::from_value(wire.clone()).unwrap();
        assert!(matches!(
            event,
            EventKind::PermissionRequest {
                managed: true,
                review_status: Some(_),
                ..
            }
        ));
        assert_eq!(serde_json::to_value(event).unwrap(), wire);

        wire["windowsElevation"] = Value::Bool(true);
        wire["reviewStatus"] = Value::String("manual".into());
        wire["reviewReason"] = Value::String("required".into());
        let event: EventKind = serde_json::from_value(wire.clone()).unwrap();
        assert!(matches!(
            event,
            EventKind::PermissionRequest {
                windows_elevation: true,
                ..
            }
        ));
        assert_eq!(serde_json::to_value(event).unwrap(), wire);
    }

    #[test]
    fn seq_monotonic_and_replay() {
        let mut buf = EventBuffer::new();
        assert_eq!(buf.push("s", EventKind::Start { model: "m".into() }), 0);
        assert_eq!(buf.push("s", EventKind::Delta { text: "a".into() }), 1);
        assert_eq!(
            buf.push(
                "s",
                EventKind::Done {
                    stop_reason: "end".into()
                }
            ),
            2
        );
        let replay = buf.after(1);
        assert_eq!(replay.len(), 1);
        assert_eq!(replay[0].seq, 2);
    }

    #[test]
    fn utc_format() {
        assert_eq!(format_utc_secs(0), "1970-01-01T00:00:00Z");
        assert_eq!(format_utc_secs(1_750_000_000), "2025-06-15T15:06:40Z");
    }

    #[test]
    fn reasoning_fallback_is_a_separate_stream_event() {
        let event = EventKind::ReasoningFallback;
        assert_eq!(event.type_name(), "reasoning_fallback");
        assert_eq!(
            serde_json::to_value(event).unwrap(),
            serde_json::json!({ "kind": "reasoning_fallback" })
        );
    }

    #[test]
    fn reset_event_uses_node_wire_shape() {
        let value = serde_json::to_value(EventKind::Reset).unwrap();
        assert_eq!(value, serde_json::json!({ "kind": "reset" }));
        let decoded: EventKind = serde_json::from_value(value).unwrap();
        assert!(matches!(decoded, EventKind::Reset));
        assert_eq!(decoded.type_name(), "reset");
    }

    #[test]
    fn host_event_carries_its_name_and_payload_flat() {
        let value = serde_json::to_value(EventKind::HostEvent {
            event: "onlineGroups.changed".into(),
            payload: serde_json::json!({ "action": "identity" }),
        })
        .unwrap();
        assert_eq!(
            value,
            serde_json::json!({ "kind": "host_event", "event": "onlineGroups.changed", "payload": { "action": "identity" } })
        );
        let decoded: EventKind = serde_json::from_value(value).unwrap();
        assert_eq!(decoded.type_name(), "host_event");
    }

    #[test]
    fn live_event_buffer_evicts_old_frames_and_keeps_latest_seq() {
        let mut buf = EventBuffer::new();
        for index in 0..(MAX_LIVE_EVENTS + 32) {
            buf.push("live", EventKind::Delta { text: format!("t{index}") });
        }
        assert_eq!(buf.len(), MAX_LIVE_EVENTS);
        assert!(buf.bytes() <= MAX_LIVE_BYTES);
        assert_eq!(buf.next_seq(), (MAX_LIVE_EVENTS + 32) as u64);
        let replay = buf.after(-1);
        assert_eq!(replay.len(), MAX_LIVE_EVENTS);
        assert_eq!(replay.first().unwrap().seq, 32);
    }

    #[test]
    fn chat_event_buffer_is_capped_by_frames_and_bytes() {
        let mut buf = EventBuffer::for_chat();
        for index in 0..(MAX_REPLAY_EVENTS + 64) {
            buf.push("chat", EventKind::Delta { text: format!("frame-{index}") });
        }
        assert_eq!(buf.len(), MAX_REPLAY_EVENTS);
        assert!(buf.bytes() <= MAX_REPLAY_BYTES);
        let replay = buf.after(-1);
        assert_eq!(replay.first().unwrap().seq, 64);

        let mut large = EventBuffer::for_chat();
        for _ in 0..32 {
            large.push("chat", EventKind::Delta { text: "x".repeat(256 * 1024) });
        }
        assert!(large.bytes() <= MAX_REPLAY_BYTES);
        assert!(large.len() < 32);
    }
}
