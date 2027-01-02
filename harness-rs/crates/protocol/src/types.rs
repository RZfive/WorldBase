//! 协议核心数据类型：能力协商、会话、消息、工具描述、设置。

use serde::{Deserialize, Serialize};
use serde_json::Value;

// Keep application DTOs reachable through the historic
// `worldbase_protocol::types::*` import path used across the workspace.
pub use crate::application::*;

/// 宿主握手声明。harness 据此过滤工具集与方法访问。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Capabilities {
    /// 如 desktop / mobile-ios / mobile-android / cli / server。
    pub platform: String,
    /// 宿主提供的能力，如 subprocess / port_binding / webview / webhook_receiver。
    #[serde(default)]
    pub features: Vec<String>,
    /// 显式排除项（移动端在握手时排除 harness 中存在的桌面能力）。
    #[serde(default)]
    pub excludes: Vec<String>,
}

impl Capabilities {
    pub fn desktop() -> Self {
        Self {
            platform: "desktop".into(),
            features: vec![
                "subprocess".into(),
                "port_binding".into(),
                "webhook_receiver".into(),
                "webview_automation".into(),
                "interactive".into(),
                "computer_screen_capture".into(),
                "computer_input_injection".into(),
            ],
            excludes: vec![],
        }
    }

    pub fn mobile(platform: &str) -> Self {
        Self {
            platform: platform.into(),
            features: vec![
                "lightweight_runtime".into(),
                "webview_automation".into(),
                // 移动端 UI 可应答权限询问 / ask_user / 页面自动化
                "interactive".into(),
            ],
            excludes: vec![
                "subprocess".into(),
                "port_binding".into(),
                "webhook_receiver".into(),
            ],
        }
    }

    pub fn cli() -> Self {
        Self::desktop()
    }

    pub fn has(&self, feature: &str) -> bool {
        self.features.iter().any(|f| f == feature)
    }

    pub fn excluded(&self, feature: &str) -> bool {
        self.excludes.iter().any(|f| f == feature)
    }
}

/// 握手请求参数。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InitializeParams {
    #[serde(default = "default_protocol_version")]
    pub protocol_version: String,
    pub capabilities: Capabilities,
}

fn default_protocol_version() -> String {
    crate::PROTOCOL_VERSION.into()
}

/// 握手响应。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InitializeResult {
    pub protocol_version: String,
    pub server_version: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub local_execution_v2: bool,
    /// 能力协商后宿主可用的工具名。
    pub available_tools: Vec<ToolDescriptor>,
    /// 协商后宿主可用的方法域。
    pub available_domains: Vec<String>,
}

/// 工具描述（对齐 LLM function calling schema）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolDescriptor {
    pub name: String,
    pub description: String,
    pub input_schema: Value,
    /// 工具所属平台域：desktop 工具在移动端握手时被过滤。
    #[serde(default)]
    pub domain: String,
    /// 默认权限策略：allow / ask / deny。
    #[serde(default = "default_permission")]
    pub permission: String,
    /// Rust owns execution in Electron when this is true.  This allows a new
    /// Rust-native tool to enter the Electron catalog without adding a frozen
    /// TypeScript handler or a placeholder host callback.
    #[serde(default)]
    pub electron_native: bool,
    /// Always-on tools stay in the main model context. Discoverable tools are
    /// activated into one run by `search_tools`.
    #[serde(default)]
    pub visibility: crate::application::ToolVisibility,
    /// `builtin`, `mcp:<server>`, `skill:<name>`, `app:<app_id>`.
    #[serde(default)]
    pub source: Option<String>,
    #[serde(default)]
    pub app_id: Option<String>,
    #[serde(default)]
    pub capability_id: Option<String>,
    #[serde(default)]
    pub risk: Option<crate::application::CapabilityRisk>,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub output_schema: Option<Value>,
    #[serde(default)]
    pub manifest_hash: Option<String>,
}

fn default_permission() -> String {
    "allow".into()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    User,
    Assistant,
    System,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatMessage {
    /// 数据库行 id（分叉/编辑锚点；0 表示未落库）。
    #[serde(default)]
    pub id: i64,
    pub role: Role,
    /// 纯文本视图（渲染用）；工具调用见 `tool_calls` / `tool_results`。
    pub content: String,
    /// 原始多模态内容块。`content` 始终保留可检索的纯文本视图，`parts` 则保留
    /// 图片及 provider continuation payload，避免 Electron -> Rust 同步时丢失附件
    /// 或 Anthropic thinking signatures。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub parts: Vec<ChatContentPart>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tool_calls: Vec<ToolCallRecord>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tool_results: Vec<ToolResultRecord>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created_at: Option<String>,
}

/// 与 Electron 的 `MessageContent` 对齐的可持久化消息内容块。
///
/// 文本和图片是跨客户端公开的内容块。Thinking/redacted-thinking 是 provider
/// 私有的、不可展示的 Anthropic continuation 块；它们仍需落库，才能在 Rust
/// app-server 重启后把签名/密文原样发回 Messages API。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ChatContentPart {
    Text {
        text: String,
    },
    ImageUrl {
        image_url: ImageUrl,
    },
    /// Anthropic extended-thinking block. The signature is opaque and must be
    /// replayed byte-for-byte when a tool result continues the response.
    Thinking {
        thinking: String,
        signature: String,
    },
    /// Anthropic encrypted/redacted thinking payload. Keep it opaque.
    RedactedThinking {
        data: String,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageUrl {
    pub url: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolCallRecord {
    pub id: String,
    pub name: String,
    pub args: Value,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolResultRecord {
    pub tool_call_id: String,
    pub name: String,
    pub content: String,
    #[serde(default)]
    pub is_error: bool,
    /// Wall time of this call, when measured. Display metadata only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationMeta {
    pub id: String,
    pub title: String,
    pub created_at: String,
    pub updated_at: String,
    #[serde(default)]
    pub message_count: i64,
    #[serde(default)]
    pub agent_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub forked_from_conversation_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub forked_from_message_id: Option<i64>,
    #[serde(default)]
    pub fork_depth: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationDetail {
    #[serde(flatten)]
    pub meta: ConversationMeta,
    pub messages: Vec<ChatMessage>,
}

/// Electron → Rust conversation history synchronization payload.
/// The current user turn is excluded so `chat.send` appends it exactly once.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationSyncParams {
    pub id: String,
    /// Optional because not every sync carries user-visible metadata. A
    /// missing title must not overwrite the real Electron catalog title with
    /// the generic placeholder used when a conversation is first created.
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub agent_id: Option<String>,
    /// When true, `messages` is the host's complete persisted snapshot and
    /// replaces Rust's copy, including an explicitly empty history. Older
    /// clients retain the append-only reconciliation behavior by default.
    #[serde(default)]
    pub authoritative: bool,
    /// Marks the conversation as part of the user-visible Electron catalog
    /// so cross-conversation search only sees real chats.
    #[serde(default)]
    pub listed: Option<bool>,
    /// Host catalog snapshots are flattened display text and must not replace
    /// Rust provider history (thinking signatures, tool carriers). They update
    /// a search-only transcript mirror unless no Rust provider history exists.
    #[serde(default)]
    pub catalog_mirror: bool,
    /// Host catalog timestamp, kept separate from message activity so the
    /// cross-conversation list order matches Electron's sidebar.
    #[serde(default)]
    pub updated_at: Option<String>,
    #[serde(default)]
    pub messages: Vec<ChatMessage>,
}

/// chat.send 参数。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatSendParams {
    pub conversation_id: String,
    pub text: String,
    #[serde(default)]
    pub agent_id: Option<String>,
    /// 本条消息使用的供应商覆盖（客户端快速切换）。
    #[serde(default)]
    pub provider_id: Option<String>,
    /// 本条消息使用的模型覆盖。
    #[serde(default)]
    pub model: Option<String>,
    /// Structured content for the pending user message. `text` remains the
    /// canonical plain-text projection for storage/search and old clients.
    #[serde(default)]
    pub content_parts: Vec<ChatContentPart>,
    #[serde(flatten)]
    pub context: ChatRunContext,
}

/// Short, untrusted UI snapshots for this request. These are hints, not
/// capability grants, and are never copied into the conversation transcript.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct ActiveSurfaceContext {
    pub page: Option<String>,
    pub terminal: Option<String>,
    pub code: Option<String>,
    /// Local id only. Resolving an action still requires the run catalog.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub light_app_id: Option<String>,
}

/// Per-run handling of interactive permission prompts. A missing mode keeps
/// the traditional host-managed contract for existing clients.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AuthMode {
    Strict,
    Review,
    /// Legacy approval-only mode. Never interpret a stored Auto as Full.
    Auto,
    Full,
}

/// The preference never grants tools that an agent or the host denied.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SubagentMode {
    #[default]
    Auto,
    Parallel,
    /// Explicitly managed work. A return is not an acceptance.
    Team,
    Off,
}

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct SubagentOptions {
    pub mode: SubagentMode,
    pub max_parallel: Option<u8>,
    /// Configured by the desktop host across runs, never a tool argument.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub shared_max_parallel: Option<u8>,
}

impl SubagentOptions {
    pub fn parallelism(self) -> usize {
        self.max_parallel.unwrap_or(4).max(1) as usize
    }
}

/// Ephemeral execution context passed by a host for one agent run.
/// It is intentionally separate from the persisted conversation and agent
/// definition: settings, group state and a selected folder can change between
/// turns without mutating the reusable agent record.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ChatRunContext {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subagents: Option<SubagentOptions>,
    /// Host-selected, per-turn capabilities. The model cannot add executors.
    /// The desktop still authorizes outbound work.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub subagent_executors: Vec<String>,
    /// Allow the root model to choose from this roster in Auto or Parallel
    /// mode. This does not grant an executor or approve a transfer.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub subagent_ai_selection: bool,
    /// Subset of the host selection explicitly requested by the user. This
    /// affects completion checks on the root only, never authorization.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub subagent_requested_executors: Vec<String>,
    /// Legacy hosts may send this hint. It no longer controls scheduling.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subagent_demo_count: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subagent_proposals: Option<bool>,
    /// The host owns this side chat's history. Even an empty array starts
    /// an isolated in-memory transcript and never syncs a saved conversation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub side_chat_history: Option<Vec<ChatMessage>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auth_mode: Option<AuthMode>,
    /// User-authored task only. Never fall back to a prompt enriched with attachments.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approval_intent: Option<String>,
    #[serde(default)]
    pub active_surface: ActiveSurfaceContext,
    /// Per-run prompt additions supplied by Electron's agent/group/memory
    /// context. They are deliberately run-scoped and never persisted as an
    /// agent's base persona.
    #[serde(default)]
    pub system_prompt_sections: Vec<String>,
    #[serde(default)]
    pub active_skill_contents: Vec<String>,
    /// IDs from the host's skill picker. Resolve only after applying this
    /// run's MCP server policy, never through a local path or display name.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub active_mcp_skill_ids: Vec<String>,
    /// Electron agent policy. An empty allow list means all tools; deny always
    /// wins. Custom descriptors are host-executed domain tools.
    #[serde(default)]
    pub allowed_tool_names: Vec<String>,
    #[serde(default)]
    pub denied_tool_names: Vec<String>,
    #[serde(default)]
    pub custom_tools: Vec<ToolDescriptor>,
    /// The selected folder workspace only affects workspace tools. Managed
    /// project tools continue resolving `project_id` in the app project's root.
    #[serde(default)]
    pub workspace_root: Option<String>,
    /// Additional selected folders. Relative tool paths still use workspace_root.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub additional_workspace_roots: Vec<String>,
    /// Separate from writable folders. Only the root task's read-only
    /// executor can consume these, never a project, child or tool RPC.
    /// An explicit empty selection still enables Bot folder requests.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub read_only_workspace_roots: Option<Vec<String>>,
    /// Individual local files attached or bound by the desktop host for this
    /// turn. These never become workspace roots or general filesystem grants.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub document_paths: Vec<String>,
    #[serde(default)]
    pub target_project_id: Option<String>,
    /// Restricts this run to the Electron MCP server IDs explicitly selected
    /// by the caller. Matching Node, `None` and an empty list both mean every
    /// enabled configured server; only a non-empty list narrows the catalog.
    #[serde(default)]
    pub allowed_mcp_server_ids: Option<Vec<String>>,
    #[serde(default)]
    pub enable_thinking: Option<bool>,
    #[serde(default)]
    pub reasoning_effort: Option<String>,
    /// A chat can opt out of its model's persistent default for this run.
    /// An explicit true still requires the saved model opt-in.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub persistent_reasoning: Option<bool>,
    #[serde(default)]
    pub temperature: Option<f32>,
    /// Enables the Rust-owned coding verification gate for this run. The
    /// coding policy and project profiles remain in `worldbase-coding`; this
    /// flag only selects the run mode and is intentionally optional for old
    /// clients.
    #[serde(default)]
    pub coding_mode: bool,
    /// Per-run dollar (or configured currency) cap supplied by Electron.
    /// Rust checks this after every completed provider call before it starts
    /// another agent-loop iteration.
    #[serde(default)]
    pub budget_limit: Option<f64>,
    /// Rust-owned long-term memory scopes for this run.  Electron supplies
    /// the resolved IDs so Rust can build the prompt without consulting the
    /// TypeScript memory store.
    #[serde(default)]
    pub memory_scopes: Vec<MemoryScopeRef>,
    /// A host can narrow the shared policy for a particular private chat.
    #[serde(default)]
    pub memory_mode: MemoryMode,
    /// Opt in to Harness-managed recall and completion for a local chat.
    /// Supply only the human-entered text, before adding document excerpts.
    /// Omit this for hosts managing ingestion themselves and for one-shot calls.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_memory_text: Option<String>,
    /// A private desktop chat asks the harness to commit its original
    /// approved draft at successful completion using the host's scopes.
    #[serde(default)]
    pub complete_memory_turn: bool,
    /// The host enabled project memory for a single selected local folder.
    #[serde(default)]
    pub folder_memory: bool,
    /// Derived by the root after workspace normalization. A memory namespace
    /// is never a target or permission for managed-project tools.
    #[serde(skip)]
    pub folder_memory_id: Option<String>,
    /// The current user message used for scoped memory retrieval.
    #[serde(default)]
    pub memory_query: Option<String>,
    /// Runtime embedding model for the shared memory pipeline. The host
    /// (Electron Memory Settings) still owns model selection and credentials;
    /// the harness only acts as the provider API adapter and indexes the
    /// shared `agent-memory` databases (design §12/§17). Absent ⇒ keyword
    /// (FTS5) recall only; no vector work and no embedding network calls.
    #[serde(default)]
    pub memory_embedding: Option<MemoryEmbeddingRuntimeConfig>,
    /// Enables OS-level Computer Use tools for this run. The UI toggle is
    /// intentionally ephemeral and does not alter the persisted conversation.
    #[serde(default)]
    pub computer_use_enabled: bool,
    /// 无人值守运行（定时任务）的工具权限授权。为 true 时权限引擎把 ask 类
    /// 工具（含 shell）视为允许，毁灭性命令仍然拒绝；只应由任务保存的
    /// toolPolicy 设置，交互式运行永远不需要它。
    #[serde(default)]
    pub auto_approve_permissions: bool,
    /// Parent run's already-activated discoverable tool names. Subagent runs
    /// seed their run catalog from this list instead of silently losing tools
    /// the parent exposed to the model.
    #[serde(default)]
    pub inherited_tool_names: Vec<String>,
    /// Host grant for this run to read other chats listed in the local catalog.
    #[serde(default)]
    pub cross_conversation_recall: bool,
    /// Terminal relies on a revocable persistent grant. Can only restrict a run.
    #[serde(default)]
    pub require_cli_history: bool,
    /// Only an explicitly delegated run (e.g. a Bot) may pass an existing
    /// recall grant to children. This flag cannot grant access on its own.
    #[serde(default)]
    pub inherit_cross_conversation_recall: bool,
    /// Project IDs bound to this run. `None` leaves project selection open to
    /// the existing project-existence checks; `Some([])` denies all managed
    /// projects.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allowed_project_ids: Option<Vec<String>>,
}

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum MemoryMode {
    #[default]
    Normal,
    ReadOnly,
    Off,
    /// Internal result of switching off recall but keeping learning enabled.
    #[serde(skip_deserializing)]
    WriteOnly,
}

impl MemoryMode {
    pub fn can_read(self) -> bool {
        matches!(self, Self::Normal | Self::ReadOnly)
    }
    pub fn can_update(self) -> bool {
        matches!(self, Self::Normal | Self::WriteOnly)
    }
    pub fn narrow(self, read: bool, write: bool) -> Self {
        match (self.can_read() && read, self.can_update() && write) {
            (true, true) => Self::Normal,
            (true, false) => Self::ReadOnly,
            (false, true) => Self::WriteOnly,
            (false, false) => Self::Off,
        }
    }
}

/// A concrete memory scope selected for one agent run.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct MemoryScopeRef {
    pub scope_type: String,
    pub scope_id: String,
}

/// Per-run embedding model description handed to the harness by the host.
/// The harness generates vectors through the provider API and stores them in
/// the shared derived index; it never bundles or downloads model weights.
#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MemoryEmbeddingRuntimeConfig {
    pub provider_id: String,
    pub base_url: String,
    pub api_key: String,
    pub model_id: String,
    #[serde(default)]
    pub dimensions: Option<u32>,
    /// `cosine` | `dot` | `l2`; defaults to `cosine`.
    #[serde(default)]
    pub distance: Option<String>,
    #[serde(default)]
    pub normalized: Option<bool>,
    /// Input template prefix, e.g. `query: ` / `passage: `.
    #[serde(default)]
    pub query_prefix: Option<String>,
    #[serde(default)]
    pub document_prefix: Option<String>,
}

impl ChatRunContext {
    pub fn memory_project(&self) -> Option<&str> {
        self.target_project_id
            .as_deref()
            .or(self.folder_memory_id.as_deref())
    }
}

/// chat.send 返回：流 id，事件经通知下发。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatSendResult {
    pub stream_id: String,
    /// 已落库的 user 消息 id（seq 0 事件）。
    pub user_message_seq: u64,
    /// Short-lived token that resolves direct `tool.call` requests to this
    /// run's Rust-held catalog. It carries no permission by itself.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_capability_token: Option<String>,
}

/// Add a user instruction to exactly one live chat.send stream.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatSteerParams {
    pub stream_id: String,
    pub text: String,
}

/// chat.resume 参数：断线重连后从 afterSeq 之后续传事件。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatResumeParams {
    pub stream_id: String,
    pub after_seq: i64,
}

/// chat.abort 参数。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatAbortParams {
    #[serde(default)]
    pub stream_id: Option<String>,
    #[serde(default)]
    pub conversation_id: Option<String>,
}

/// 权限询问请求（harness → 宿主 反向请求 params）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionRequest {
    pub request_id: String,
    pub tool_name: String,
    pub args_summary: String,
}

/// 宿主对权限询问的应答。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionDecision {
    pub request_id: String,
    pub allow: bool,
}

/// 设置项（KV）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingEntry {
    pub key: String,
    pub value: Value,
}

/// provider 配置（settings 中 provider.* 键）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderConfig {
    /// anthropic / openai / mock（由 api_protocol 解析）。
    pub kind: String,
    pub model: String,
    #[serde(default)]
    pub api_key: String,
    #[serde(default)]
    pub base_url: Option<String>,
}

impl Default for ProviderConfig {
    fn default() -> Self {
        // 无 key 时用 mock provider，保证 harness 全链路可运行、可测试。
        Self {
            kind: "mock".into(),
            model: "mock-1".into(),
            api_key: String::new(),
            base_url: None,
        }
    }
}

/// 供应商条目（对齐桌面端 AIProvider，移动端"我的→供应商"管理）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderEntry {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub base_url: String,
    #[serde(default)]
    pub api_key: String,
    /// "" (auto) / "openai" / "anthropic"。auto：baseUrl 含 anthropic → anthropic 协议。
    #[serde(default)]
    pub api_protocol: String,
    #[serde(default)]
    pub models: Vec<ModelInfo>,
    #[serde(default)]
    pub active_model: String,
    /// 0.0–2.0，缺省由 provider 决定。
    #[serde(default)]
    pub temperature: Option<f32>,
    /// Saved provider default. Per-run ChatRunContext can explicitly override
    /// this in either direction.
    #[serde(default)]
    pub enable_thinking: bool,
    /// 生图能力（OpenAI images 接口）。
    #[serde(default)]
    pub image_generation: bool,
}

/// 模型信息（对齐桌面端模型设置：上下文窗口 + 单价）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelInfo {
    pub id: String,
    /// 上下文窗口（K tokens），0 表示未知。
    #[serde(default)]
    pub context_window_k: u32,
    /// Exact observed/catalog limit. Older hosts only supply contextWindowK.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_window_tokens: Option<u32>,
    /// Maximum completion size declared by the model catalog. Independent
    /// of the context window. Older clients do not supply this field.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_output_tokens: Option<u32>,
    /// 输入单价（元或美元 / 1M tokens）。
    #[serde(default)]
    pub input_price: f64,
    /// 输出单价（/ 1M tokens）。
    #[serde(default)]
    pub output_price: f64,
    /// Cached-input price (/ 1M tokens), when the provider reports it.
    #[serde(default)]
    pub cache_read_price: f64,
    /// 该模型支持图片生成（OpenAI images 接口）。
    #[serde(default)]
    pub image_generation: bool,
    /// 该模型支持图片编辑（参考图输入）。
    #[serde(default)]
    pub image_editing: bool,
    #[serde(default)]
    pub persistent_reasoning: bool,
}

/// 供应商集合（settings."providers"）。
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ProvidersConfig {
    #[serde(default)]
    pub providers: Vec<ProviderEntry>,
    #[serde(default)]
    pub active_provider_id: Option<String>,
}

/// Agent 定义（对齐桌面 AgentDefinition 的移动子集）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentDefinition {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub icon: String,
    #[serde(default)]
    pub description: String,
    /// 人设/系统提示词。
    #[serde(default)]
    pub system_prompt: String,
    #[serde(default)]
    pub provider_id: Option<String>,
    #[serde(default)]
    pub model_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub temperature: Option<f64>,
    #[serde(default)]
    pub skill_ids: Vec<String>,
    #[serde(default = "default_agent_reasoning_strength")]
    pub reasoning_strength: String,
    #[serde(default)]
    pub allowed_tools: Vec<String>,
    #[serde(default)]
    pub denied_tools: Vec<String>,
    #[serde(default = "default_agent_memory_scopes")]
    pub memory_scopes: Vec<String>,
    #[serde(default)]
    pub memory_write_policy: AgentMemoryWritePolicy,
    #[serde(default)]
    pub auto_reply_policy: AgentAutoReplyPolicy,
    #[serde(default)]
    pub created_at: String,
    #[serde(default)]
    pub updated_at: String,
}

fn default_agent_reasoning_strength() -> String {
    "medium".into()
}

fn default_agent_memory_scopes() -> Vec<String> {
    vec!["user".into(), "agent".into(), "project".into()]
}

/// Memory write permissions attached to an Agent Workspace agent.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentMemoryWritePolicy {
    #[serde(default = "default_true")]
    pub allow_user_traits: bool,
    #[serde(default = "default_true")]
    pub allow_agent_skills: bool,
    #[serde(default = "default_true")]
    pub allow_steps: bool,
    #[serde(default = "default_true")]
    pub allow_knowledge: bool,
}

impl Default for AgentMemoryWritePolicy {
    fn default() -> Self {
        Self {
            allow_user_traits: true,
            allow_agent_skills: true,
            allow_steps: true,
            allow_knowledge: true,
        }
    }
}

/// Auto-reply policy used by channel/group routing.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentAutoReplyPolicy {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default = "default_true")]
    pub require_mention: bool,
}

impl Default for AgentAutoReplyPolicy {
    fn default() -> Self {
        Self {
            enabled: false,
            require_mention: true,
        }
    }
}

fn default_true() -> bool {
    true
}

/// Durable Agent Workspace group definition.  This is intentionally kept
/// separate from [`GroupSessionMeta`], which represents a live collaboration
/// run.  The shape mirrors Electron's `AgentGroupDefinition` so the settings
/// IPC can switch ownership without converting through the session model.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentGroupDefinition {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub coordinator_agent_id: String,
    #[serde(default)]
    pub member_agent_ids: Vec<String>,
    #[serde(default)]
    pub local_workers: Vec<RoomLocalWorker>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub room_context_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_root: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_root_name: Option<String>,
    #[serde(default = "default_agent_group_max_rounds")]
    pub max_rounds: u32,
    #[serde(default = "default_agent_group_parallel_workers")]
    pub max_parallel_workers: u32,
    #[serde(default)]
    pub shared_memory_scopes: Vec<String>,
    #[serde(default = "default_agent_group_visibility")]
    pub visibility: String,
    #[serde(default)]
    pub created_at: String,
    #[serde(default)]
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoomLocalWorker {
    pub id: String,
    pub kind: String,
    pub role: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub instructions: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
    #[serde(default)]
    pub exit_after_task: bool,
}

fn default_agent_group_max_rounds() -> u32 {
    2
}

fn default_agent_group_parallel_workers() -> u32 {
    2
}

fn default_agent_group_visibility() -> String {
    "summary_only".to_string()
}

/// 会话分叉/编辑请求（对齐桌面 message-branching）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForkParams {
    pub conversation_id: String,
    /// 锚点消息 id（user 消息）。
    pub message_id: i64,
    /// 编辑模式下的新文本。
    #[serde(default)]
    pub new_text: Option<String>,
    /// A client sending the edited turn through chat.send needs only the
    /// preceding context. Plain forks still include the selected message.
    #[serde(default)]
    pub before_anchor: bool,
    /// "fork"（默认，安全分叉）| "inplace"（截断原会话，破坏性）。
    #[serde(default)]
    pub mode: String,
}

/// 分叉结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForkResult {
    /// fork 模式返回新会话 id；inplace 返回原会话 id。
    pub conversation_id: String,
    pub truncated: i64,
}

/// 图像生成任务/条目（对齐桌面 image-studio 精简版）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageEntry {
    pub id: String,
    pub prompt: String,
    #[serde(default)]
    pub provider_id: Option<String>,
    #[serde(default)]
    pub model: String,
    /// 服务端文件名，GET /studio/{id} 取图。
    pub file: String,
    pub created_at: String,
    #[serde(default)]
    pub folder: String,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub meta: serde_json::Value,
}

/// 图库查询参数。
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ImageQuery {
    #[serde(default)]
    pub limit: Option<u32>,
    #[serde(default)]
    pub offset: Option<u32>,
    #[serde(default)]
    pub folder: Option<String>,
    #[serde(default)]
    pub tag: Option<String>,
    /// All requested tags must be present. `tag` is retained as the compact
    /// legacy spelling used by the original Studio RPC.
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub search: Option<String>,
}

/// Rust-owned paginated image-library result. The Electron renderer maps this
/// to its URL-bearing view type; byte serving remains a host protocol concern.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ImagePage {
    pub images: Vec<ImageEntry>,
    pub total: u32,
    #[serde(default)]
    pub next_offset: Option<u32>,
}

/// Folder metadata including image IDs suitable for host-generated covers.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ImageFolder {
    pub name: String,
    pub count: u32,
    #[serde(default)]
    pub cover_image_ids: Vec<String>,
}

/// A saved lightweight app. List results omit view source and action bodies.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct LightApp {
    pub id: String,
    pub name: String,
    pub description: String,
    pub created_at: String,
    pub updated_at: String,
    pub version: String,
    pub enabled: bool,
    pub format: String,
    pub permissions: Vec<String>,
    pub surfaces: Vec<String>,
    pub actions: Vec<LightAppAction>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub html: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tsx: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LightAppAction {
    pub name: String,
    pub description: String,
    #[serde(default = "lightapp_object_schema")]
    pub input_schema: Value,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub code: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wasm: Option<LightAppWasm>,
    #[serde(default)]
    pub mutates: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LightAppWasm {
    pub base64: String,
    pub export: String,
    pub args: Vec<String>,
}

fn lightapp_object_schema() -> Value {
    serde_json::json!({"type":"object","properties":{}})
}

impl LightApp {
    pub fn catalog_id(&self) -> String {
        format!("worldbase.lightapp.{}", self.id)
    }

    pub fn metadata(mut self) -> Self {
        self.html = None;
        self.tsx = None;
        for action in &mut self.actions {
            action.code.clear();
            action.wasm = None;
        }
        self
    }
}

/// 用量统计条目。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageEntry {
    pub id: i64,
    pub ts: String,
    #[serde(default)]
    pub conversation_id: Option<String>,
    #[serde(default)]
    pub provider_id: Option<String>,
    #[serde(default)]
    pub model: String,
    pub input_tokens: u64,
    pub output_tokens: u64,
    #[serde(default)]
    pub cache_read_tokens: Option<u64>,
    /// 成本（与单价同币种）。
    pub cost: f64,
}

/// Older databases did not record cache reads. Their inputs contribute to
/// total usage but cannot contribute to either side of the cache ratio.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct CacheUsage {
    pub cache_read_tokens: u64,
    pub cache_tracked_input_tokens: u64,
}

/// 用量汇总（对齐桌面 UsagePanel：按日 + 按模型）。
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct UsageSummary {
    #[serde(flatten, default)]
    pub cache: CacheUsage,
    pub daily: Vec<DailyUsage>,
    pub by_model: Vec<ModelUsage>,
    pub total_cost: f64,
    pub total_input_tokens: u64,
    pub total_output_tokens: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DailyUsage {
    #[serde(flatten, default)]
    pub cache: CacheUsage,
    pub day: String,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cost: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ModelUsage {
    #[serde(flatten, default)]
    pub cache: CacheUsage,
    pub model: String,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cost: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageGenerateParams {
    pub prompt: String,
    /// Chat queue receipt, retained locally to find all images from this job.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub queue_id: Option<String>,
    /// "generate"（默认）| "edit"（输入参考图）。
    #[serde(default)]
    pub mode: String,
    #[serde(default)]
    pub negative_prompt: Option<String>,
    /// "1:1" | "3:2" | "2:3" | "16:9" | "9:16" | "4:3" | "3:4"
    #[serde(default)]
    pub aspect: Option<String>,
    /// Explicit pixel size (for example 1024x1024), taking precedence over
    /// aspect/resolution exactly as Electron's Image Studio does.
    #[serde(default)]
    pub size: Option<String>,
    /// "1K"（默认）| "2K" | "4K"
    #[serde(default)]
    pub resolution: Option<String>,
    /// auto（默认）| low | medium | high
    #[serde(default)]
    pub quality: Option<String>,
    /// png（默认）| jpeg | webp
    #[serde(default)]
    pub format: Option<String>,
    #[serde(default)]
    pub n: Option<u32>,
    #[serde(default)]
    pub provider_id: Option<String>,
    /// 使用的模型（缺省供应商 active_model）。
    #[serde(default)]
    pub model: Option<String>,
    /// edit 模式的参考图（base64，来自图库或上传）。
    #[serde(default)]
    pub input_image_b64: Option<String>,
    /// Image Studio's native data-URL list for multi-image edits.
    #[serde(default)]
    pub input_images: Vec<String>,
    /// Optional gallery folder for generated entries.
    #[serde(default)]
    pub folder: Option<String>,
    /// Optional gallery tags for generated entries.
    #[serde(default)]
    pub tags: Vec<String>,
}

/// 群组黑板（对齐桌面 SharedBoard 六字段）。
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct GroupBoard {
    #[serde(default)]
    pub goal: String,
    #[serde(default)]
    pub assumptions: Vec<String>,
    #[serde(default)]
    pub tasks: Vec<GroupBoardTask>,
    #[serde(default)]
    pub decisions: Vec<String>,
    #[serde(default)]
    pub evidence_refs: Vec<String>,
    #[serde(default)]
    pub open_questions: Vec<String>,
}

/// A structured shared-board task. Electron has always treated tasks
/// differently from the board's other string lists: ownership, lifecycle and
/// a short status summary are part of the native group contract.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GroupBoardTask {
    pub id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_agent_id: Option<String>,
    #[serde(default = "default_group_task_status")]
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
}

fn default_group_task_status() -> String {
    "todo".into()
}

/// A field-level board mutation recorded by the Rust-owned group session.
/// Keeping the original JSON payload mirrors Electron's audit log and avoids
/// flattening task updates into lossy text.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GroupBoardUpdate {
    pub id: String,
    pub group_id: String,
    pub agent_id: String,
    pub agent_name: String,
    pub field: String,
    pub op: String,
    pub payload: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    pub at: String,
}

/// A point-to-point group consultation. It is emitted twice, once while the
/// target is running and again with its terminal status, just like Electron's
/// GroupSession message bus.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GroupPeerMessage {
    pub id: String,
    pub group_id: String,
    pub from_agent_id: String,
    pub from_agent_name: String,
    pub to_agent_id: String,
    pub to_agent_name: String,
    pub request: String,
    #[serde(default)]
    pub response: String,
    pub status: String,
    pub round: u32,
    pub created_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolved_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// A direct member reply to the end user, surfaced through the parent native
/// group stream rather than being relayed by Electron's TypeScript harness.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GroupDirectReply {
    pub id: String,
    pub group_id: String,
    pub group_name: String,
    pub agent_id: String,
    pub agent_name: String,
    pub content: String,
    pub round: u32,
    pub endorsed: bool,
    pub at: String,
}

/// 宿主反向请求帧（harness → 宿主，宿主以 host.respond 应答）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostRequest {
    pub request_id: String,
    /// ask_user / page_automation / dialog
    pub kind: String,
    pub payload: serde_json::Value,
}

/// 记忆条目。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryEntry {
    pub id: i64,
    pub content: String,
    #[serde(default)]
    pub tags: Vec<String>,
    pub created_at: String,
    #[serde(default)]
    pub score: Option<f64>,
}

/// Electron Agent Workspace memory entry.  The legacy `MemoryEntry` above is
/// retained for the `memory.add/search` tool contract; this richer shape is
/// used by the `memory.list/save/...` RPCs and maps one-to-one to Electron's
/// `memory_entries` table. The compactor compares a snapshot of this record
/// before applying a plan to avoid replacing edits made while a model ran.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceMemoryEntry {
    /// Read-only metadata managed by the local store. Omitted by older clients.
    #[serde(flatten, default)]
    pub lifecycle: MemoryLifecycle,
    #[serde(default)]
    pub id: String,
    #[serde(default = "default_memory_scope_type")]
    pub scope_type: String,
    #[serde(default)]
    pub scope_id: String,
    #[serde(default = "default_memory_type")]
    pub memory_type: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub summary: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub details: Option<String>,
    /// Verbatim user evidence when available; never fabricated from a summary.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_text: Option<String>,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_conversation_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_session_id: Option<String>,
    #[serde(default)]
    pub source_message_ids: Vec<String>,
    #[serde(default = "default_memory_score")]
    pub importance: f64,
    #[serde(default = "default_memory_score")]
    pub confidence: f64,
    #[serde(default)]
    pub pinned: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_used_at: Option<String>,
    #[serde(default)]
    pub created_at: String,
    #[serde(default)]
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct MemoryLifecycle {
    /// Only read from the catalog. A host cannot mark restricted records safe.
    #[serde(skip)]
    pub restricted: bool,
    pub origin: String,
    pub status: String,
    pub evidence_count: u32,
    /// Two literal spans support an enumerated preference. The item is in
    /// sourceText. The intervening list and other objects are not copied.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_predicate: Option<String>,
    /// Current meaning, independent of sightings, reads and pins.
    pub revision: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_confirmed_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<String>,
}

fn default_memory_scope_type() -> String {
    "user".into()
}

fn default_memory_type() -> String {
    "knowledge".into()
}

fn default_memory_score() -> f64 {
    0.5
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceMemorySearchOptions {
    #[serde(default)]
    pub query: Option<String>,
    #[serde(default)]
    pub scopes: Vec<MemorySearchScopeEntry>,
    #[serde(default)]
    pub memory_types: Vec<String>,
    #[serde(default)]
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MemorySearchScopeEntry {
    pub scope_type: String,
    pub scope_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct MemoryCompactionPlan {
    #[serde(default)]
    pub delete_ids: Vec<String>,
    #[serde(default)]
    pub merge_groups: Vec<MemoryMergeGroup>,
    #[serde(default)]
    pub updates: Vec<MemoryUpdatePatch>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct MemoryMergeGroup {
    #[serde(default)]
    pub ids: Vec<String>,
    #[serde(default)]
    pub target_id: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub summary: Option<String>,
    #[serde(default)]
    pub details: Option<String>,
    #[serde(default)]
    pub tags: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct MemoryUpdatePatch {
    pub id: String,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub summary: Option<String>,
    #[serde(default)]
    pub details: Option<String>,
    #[serde(default)]
    pub tags: Option<Vec<String>>,
    #[serde(default)]
    pub importance: Option<f64>,
    #[serde(default)]
    pub confidence: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct MemoryCompactionGroupResult {
    pub target_id: String,
    pub merged_ids: Vec<String>,
    pub title: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct MemoryCompactionResult {
    pub scanned: u32,
    pub deleted: u32,
    pub removed_useless: u32,
    pub merged: u32,
    pub updated: u32,
    pub retained: u32,
    pub groups: Vec<MemoryCompactionGroupResult>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryCompactionStatus {
    pub id: Option<String>,
    pub status: String,
    pub stage: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    pub scanned: u32,
    pub total_chunks: u32,
    pub completed_chunks: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_at: Option<String>,
    pub updated_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finished_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<MemoryCompactionResult>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Skill 调用参数描述。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillArgument {
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub required: bool,
}

/// Skill 的执行上下文。
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SkillContext {
    Fork,
    #[default]
    Inline,
}

impl SkillContext {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Fork => "fork",
            Self::Inline => "inline",
        }
    }
}

/// 技能描述。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillDescriptor {
    pub name: String,
    pub description: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub when_to_use: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub arguments: Vec<SkillArgument>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub allowed_tools: Vec<String>,
    #[serde(default)]
    pub context: SkillContext,
    #[serde(default)]
    pub instructions: String,
    #[serde(default)]
    pub path: String,
}

/// 定时任务的工具权限模式。任务在无人值守下运行，没有人应答权限询问。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum ScheduleToolPolicy {
    /// 标准：只执行 "allow" 策略的工具与安全命令；ask 类工具（含 shell）
    /// 一律拒绝。
    #[default]
    Standard,
    /// 自动批准：本次运行把 ask 类工具（含 shell）视为允许，毁灭性命令
    /// （rm -rf、sudo、mkfs 等 Deny 级分类）仍然拒绝。
    AutoApprove,
}

impl ScheduleToolPolicy {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Standard => "standard",
            Self::AutoApprove => "autoApprove",
        }
    }
}

/// Electron-compatible scheduled-task cadence. Legacy callers may continue
/// using [`ScheduleEntry::cron`] without populating this field.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum ScheduledTaskSchedule {
    Once {
        #[serde(rename = "runAt")]
        run_at: String,
    },
    Interval {
        #[serde(rename = "everyMinutes")]
        every_minutes: u64,
        #[serde(default, rename = "startAt", skip_serializing_if = "Option::is_none")]
        start_at: Option<String>,
    },
    Daily {
        #[serde(rename = "timeOfDay")]
        time_of_day: String,
    },
    Weekly {
        weekdays: Vec<u32>,
        #[serde(rename = "timeOfDay")]
        time_of_day: String,
    },
    Dates {
        dates: Vec<String>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduledTaskRetryPolicy {
    #[serde(default)]
    pub max_retries: u32,
    #[serde(default = "default_schedule_retry_delay_minutes")]
    pub retry_delay_minutes: u64,
}

fn default_schedule_retry_delay_minutes() -> u64 {
    5
}

impl Default for ScheduledTaskRetryPolicy {
    fn default() -> Self {
        Self {
            max_retries: 0,
            retry_delay_minutes: default_schedule_retry_delay_minutes(),
        }
    }
}

/// 定时任务。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleEntry {
    pub id: String,
    pub name: String,
    /// 标准 5 段 cron 表达式（本地时区）。
    pub cron: String,
    pub task: String,
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub last_run_at: Option<String>,
    #[serde(default)]
    pub next_run_at: Option<String>,
    /// Structured cadence used by Electron's `create_scheduled_task`. `None`
    /// identifies a legacy cron entry.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schedule: Option<ScheduledTaskSchedule>,
    #[serde(default)]
    pub selected_skill_ids: Vec<String>,
    #[serde(default)]
    pub selected_mcp_server_ids: Vec<String>,
    /// Explicit per-task folder selection. An empty list grants no file access.
    #[serde(default)]
    pub read_only_workspace_roots: Vec<String>,
    /// Optional user-selected writable folder. The instruction cannot set this grant.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_root: Option<String>,
    /// 无人值守运行的工具权限模式（标准 / 自动批准）。
    #[serde(default)]
    pub tool_policy: ScheduleToolPolicy,
    #[serde(default)]
    pub retry_policy: ScheduledTaskRetryPolicy,
    #[serde(default)]
    pub retry_scheduled_at: Option<String>,
    /// Number of retries already scheduled for the current occurrence.
    #[serde(default)]
    pub retry_attempt: u32,
    #[serde(default)]
    pub created_by: String,
    #[serde(default)]
    pub created_at: String,
    #[serde(default)]
    pub updated_at: String,
    #[serde(default)]
    pub last_status: String,
    /// Electron panel: hidden backing tasks (e.g. long-term-goal internal
    /// schedules) must not appear in the scheduler UI.
    #[serde(default)]
    pub hidden: bool,
    /// Electron panel fields preserved for round-tripping the desktop task
    /// definition through the Rust store.
    #[serde(default)]
    pub provider_id: Option<String>,
    #[serde(default)]
    pub model_id: Option<String>,
    #[serde(default)]
    pub last_report_id: Option<String>,
}

/// 群组协作模式（对齐桌面 AgentGroupCollaborationMode 5 模式）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GroupMode {
    /// 仅协调者。
    CoordinatorOnly,
    /// 定向（@成员直达）。
    Targeted,
    /// 全员讨论。
    Discussion,
    /// 协调者规划每轮成员。
    CoordinatorDecides,
    /// 被@成员自行决定拉人。
    MentionedAgentDecides,
}

/// 群组成员（一个独立 persona 的 agent 配置）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GroupMember {
    pub name: String,
    pub persona: String,
    /// Durable Electron agent ID. When present, Rust resolves the member's
    /// persisted persona, provider/model selection, and tool policy itself.
    #[serde(default)]
    pub agent_id: Option<String>,
    #[serde(default)]
    pub allowed_tool_names: Vec<String>,
    #[serde(default)]
    pub denied_tool_names: Vec<String>,
    #[serde(default)]
    pub provider: Option<ProviderConfig>,
    #[serde(default)]
    pub local_runtime: bool,
}

/// 群组会话。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GroupSessionMeta {
    pub id: String,
    pub topic: String,
    pub mode: GroupMode,
    #[serde(default)]
    pub room: bool,
    pub members: Vec<GroupMember>,
    pub created_at: String,
    #[serde(default)]
    pub status: String,
    /// 黑板（六字段结构化）。
    #[serde(default)]
    pub board: GroupBoard,
    /// Latest first-class board mutations, oldest first. The renderer only
    /// needs a short tail, but retaining the session log makes native group
    /// state inspectable through `group.get` as well.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub board_updates: Vec<GroupBoardUpdate>,
    /// Bounded recent member replies. Native rooms store full messages in
    /// their conversation, independently of this in-memory prompt window.
    #[serde(default)]
    pub rounds: Vec<GroupRoundRecord>,
    /// Preserve automatic numbering after older member replies are evicted.
    #[serde(default)]
    pub earlier_round_records: u64,
    /// 协调者成员名（默认第一个成员）。
    #[serde(default)]
    pub coordinator: Option<String>,
    /// Maximum number of members that may execute at once in a round. This
    /// mirrors Electron's group setting so the Rust route owns scheduling as
    /// well as the member/tool execution itself.
    #[serde(default = "default_group_max_parallel_workers")]
    pub max_parallel_workers: usize,
    /// HITL 注入队列（下一轮发言时进入上下文）。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub pending_injections: Vec<GroupUserInjection>,
    /// Durable members whose current round has not been finalized. This is
    /// used to validate live HITL injection targets in the Rust control plane.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub active_member_ids: Vec<String>,
}

fn default_group_max_parallel_workers() -> usize {
    2
}

/// A live user clarification for a native group. An empty target list means
/// broadcast; otherwise only matching durable member IDs receive it.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GroupUserInjection {
    #[serde(default)]
    pub id: String,
    pub content: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub target_agent_ids: Vec<String>,
    #[serde(default)]
    pub round: u32,
    #[serde(default)]
    pub created_at: String,
    /// Internal delivery acknowledgements. They let a late live injection
    /// survive into the next round instead of being discarded merely because
    /// its target completed before the local executor observed it.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub delivered_to_agent_ids: Vec<String>,
}

/// 一轮发言记录。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GroupRoundRecord {
    pub member: String,
    pub content: String,
    pub round: u32,
    pub created_at: String,
}

/// 项目（全栈 Next.js 项目运行时）状态。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectInfo {
    pub id: String,
    pub name: String,
    pub path: String,
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub dev_server: Option<DevServerInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DevServerInfo {
    pub port: u16,
    pub url: String,
    pub status: String,
    pub pid: Option<u32>,
}

/// 文档解析结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedDocument {
    pub kind: String,
    pub text: String,
    #[serde(default)]
    pub meta: Value,
}
