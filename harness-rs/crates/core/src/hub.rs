//! Hub：harness 全部服务的编排中心。一个进程一个 Hub；
//! stdio / WS / in-process transport 共享同一实例与同一 dispatcher。

use crate::application::ApplicationRegistry;
use anyhow::Result;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use tokio_util::sync::CancellationToken;
use worldbase_mcp_client::McpManager;
use worldbase_memory::Store;
use worldbase_protocol::event::StreamChannel;
use worldbase_protocol::types::{
    Capabilities, ChatRunContext, ProviderConfig, ProvidersConfig, ScheduleEntry,
};
use worldbase_scheduler::Scheduler;
use worldbase_skills::SkillRegistry;
use worldbase_tools::{filter_tools, Tool, ToolCatalogRuntime, ToolServices};

static TOOL_RESULT_CLEANUP_ONCE: std::sync::Once = std::sync::Once::new();

/// Fixed tag the application scaffold writes into generated manifests. It is
/// the marker that distinguishes a WorldBase-managed scaffold application from
/// an arbitrary managed project.
const SCAFFOLD_APPLICATION_TAG: &str = "worldbase.scaffold";

/// Upper bound on completed chat/scheduler streams kept for `chat.resume`
/// replay. Active runs are never pruned, so this only caps idle history.
pub const MAX_RETAINED_IDLE_STREAMS: usize = 128;
// A count limit alone permits 128 × 8 MiB in tool results. Share a smaller
// replay budget across completed runs, retaining the newest channels first.
const MAX_IDLE_REPLAY_BYTES: usize = 32 * 1024 * 1024;
pub(crate) const IDLE_STREAM_TTL_MS: u64 = 30 * 60 * 1_000;

/// Direct chat streams and their active children accept corrections. Enqueue and normal
/// completion share a lock so a last-moment correction cannot be acknowledged
/// just as the agent decides to finish.
#[derive(Default)]
pub struct ChatSteering {
    pending: std::sync::Mutex<Option<Vec<String>>>,
    ready: tokio::sync::Notify,
}

impl ChatSteering {
    pub(crate) fn open() -> Self {
        Self {
            pending: std::sync::Mutex::new(Some(Vec::new())),
            ..Self::default()
        }
    }

    pub(crate) fn enqueue(&self, text: String) -> bool {
        let mut pending = self.pending.lock().unwrap();
        let Some(queue) = pending.as_mut() else {
            return false;
        };
        if queue.len() >= 32 {
            return false;
        }
        queue.push(text);
        self.ready.notify_one();
        true
    }

    pub(crate) fn has_pending(&self) -> bool {
        self.pending
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|q| !q.is_empty())
    }

    pub(crate) async fn wait(&self) {
        // notify_one retains a permit across the check/await boundary.
        while !self.has_pending() {
            self.ready.notified().await;
        }
    }

    pub(crate) fn drain(&self) -> Vec<String> {
        self.pending
            .lock()
            .unwrap()
            .as_mut()
            .map(std::mem::take)
            .unwrap_or_default()
    }

    pub(crate) fn try_finish(&self) -> bool {
        let mut pending = self.pending.lock().unwrap();
        if pending.as_ref().is_some_and(|q| !q.is_empty()) {
            return false;
        }
        *pending = None;
        true
    }
}

/// The agent and tool-free reviews share one running cost and token count.
/// Provider usage is stored once per call, and the same totals reach the UI.
#[derive(Default)]
pub(crate) struct RunUsage {
    pub cost: f64,
    input: u64,
    output: u64,
}

impl RunUsage {
    pub(crate) fn record(
        &mut self,
        hub: &Hub,
        conversation_id: &str,
        entry: Option<&worldbase_protocol::types::ProviderEntry>,
        provider: &dyn worldbase_providers::Provider,
        model: &str,
        usage: &worldbase_providers::TokenUsage,
    ) -> worldbase_protocol::event::EventKind {
        let (cost, input) = hub.record_model_usage(Some(conversation_id), entry, model, usage);
        self.cost += cost;
        self.input += input;
        self.output += usage.output_tokens;
        worldbase_protocol::event::EventKind::Usage {
            provider_id: entry.map(|e| e.id.clone()),
            provider_name: entry
                .map(|e| e.name.clone())
                .unwrap_or_else(|| provider.name().to_owned()),
            model: model.to_owned(),
            input_tokens: usage.input_tokens,
            output_tokens: usage.output_tokens,
            cache_read_tokens: usage.cache_read_tokens,
            cache_creation_tokens: usage.cache_creation_tokens,
            input_includes_cache_read: usage.input_includes_cache_read,
            cost,
            total_cost: self.cost,
            total_input_tokens: self.input,
            total_output_tokens: self.output,
        }
    }
}

/// 一次 chat 运行的句柄（用于 abort 与事件续传）。
pub struct RunHandle {
    pub conversation_id: String,
    pub abort: CancellationToken,
    pub steering: Arc<ChatSteering>,
    pub capabilities: Capabilities,
    /// 宿主是否可应答权限询问（交互式宿主 = true）。
    pub interactive: bool,
    /// Explicit per-run Agent selection from `chat.send`. This takes
    /// precedence over the conversation's persisted default Agent.
    pub agent_id: Option<String>,
    /// 本轮对话的供应商/模型覆盖（客户端快速切换）。
    pub provider_id: Option<String>,
    pub model: Option<String>,
    /// Host-provided execution context for this stream. It must never bleed
    /// into a concurrent conversation, so it lives on the run handle instead
    /// of Hub-wide mutable state.
    pub context: ChatRunContext,
    /// Present only for a Rust-native group member. The collaboration tool
    /// implementations live in core, while tools only see this trait object.
    pub group_collaboration: Option<Arc<dyn worldbase_tools::GroupCollaborationRuntime>>,
    /// Internal depth for Rust-native `spawn_subagents` recursion. Root runs
    /// start at zero and spawned children are capped in core.
    pub subagent_nesting_depth: u8,
    /// A rejected administrator request cannot be retried via a different
    /// shell or terminal during the same turn.
    pub windows_elevation_declined: bool,
    /// Interactive root chats can delegate permission decisions to the harness.
    pub approval: Option<crate::approval_review::ApprovalSession>,
}

pub struct Hub {
    pub workspace: PathBuf,
    pub store: Arc<Store>,
    pub(crate) read_origins: crate::agent::source_reuse::Origins,
    pub(crate) request_annotations: crate::agent::request_annotations::RequestAnnotations,
    /// 共享记忆 embedding 队列（design §6.4）。配置由 chat 请求注入，
    /// 后台循环在此进程内消费共享的 `embedding_jobs` 表。
    pub memory_queue: Arc<worldbase_memory::MemoryEmbeddingQueue>,
    pub skills: Arc<SkillRegistry>,
    /// 内嵌 Lua 插件注册表（目录 `$WORLDBASE_HOME/plugins/<id>/`）。
    pub plugins: Arc<worldbase_plugins::PluginRegistry>,
    pub scheduler: Arc<Scheduler>,
    pub mcp: Arc<McpManager>,
    pub projects: Arc<worldbase_project_runtime::ProjectRuntime>,
    /// 全量工具集（按连接 capabilities 过滤后暴露）。
    pub tools: Vec<Arc<dyn Tool>>,
    /// stream_id → 事件通道（含 seq 缓冲，供 resume）。
    pub streams: std::sync::Mutex<HashMap<String, Arc<StreamChannel>>>,
    /// stream_id → 运行句柄。
    pub runs: std::sync::Mutex<HashMap<String, RunHandle>>,
    /// Shared for the entire lifetime of queued and active children.
    pub(crate) shared_subagent_slots: crate::subagents::SharedSlots,
    pub(crate) subagent_controls: std::sync::Mutex<HashMap<String, crate::subagents::ChildControl>>,
    /// request_id → 权限应答 sender。
    pub pending_permissions: std::sync::Mutex<HashMap<String, tokio::sync::oneshot::Sender<bool>>>,
    /// group 会话（内存态；黑板/轮次见 group crate）。
    pub group_sessions:
        std::sync::Mutex<HashMap<String, worldbase_protocol::types::GroupSessionMeta>>,
    /// LAN discovery is harness-owned so every client sees and advertises the
    /// same peer snapshot.
    pub lan_discovery: Arc<worldbase_lan::DiscoveryService>,
    /// Everything else on the local network, wired to this hub: the channel
    /// between instances, the online groups and the 19527 interface (see
    /// [`crate::lan`]). They share `lan_discovery` and hold this hub weakly.
    pub lan: Arc<crate::lan::Lan>,
    /// 全局事件广播（serve/app-server 向宿主转发）。
    pub event_tx: tokio::sync::broadcast::Sender<worldbase_protocol::event::EventFrame>,
    /// 直接注入的 provider（测试/特殊部署覆盖 settings 配置）。
    pub custom_provider:
        std::sync::Mutex<Option<std::sync::Arc<dyn worldbase_providers::Provider>>>,
    // Host-supplied credentials are for execution only. In particular,
    // provider.list/save must never expose or persist environment keys.
    runtime_providers: std::sync::Mutex<Option<ProvidersConfig>>,
    /// 宿主反向请求挂起表（host.request → host.respond）。
    pub pending_host_requests:
        std::sync::Mutex<HashMap<String, tokio::sync::oneshot::Sender<serde_json::Value>>>,
    /// Canonical application catalog (built-in, managed, MCP applications).
    pub application_registry: Arc<ApplicationRegistry>,
    /// stream_id → run-scoped catalog. Removed with the run.
    pub run_tool_catalogs: std::sync::Mutex<HashMap<String, Arc<dyn ToolCatalogRuntime>>>,
    /// run capability token → stream_id. The token only identifies the run
    /// catalog; it does not grant any permission by itself.
    pub run_tokens: std::sync::Mutex<HashMap<String, String>>,
}

struct PendingHostRequestGuard<'a> {
    pending: &'a std::sync::Mutex<HashMap<String, tokio::sync::oneshot::Sender<serde_json::Value>>>,
    request_id: String,
}

impl Drop for PendingHostRequestGuard<'_> {
    fn drop(&mut self) {
        self.pending.lock().unwrap().remove(&self.request_id);
    }
}

impl Hub {
    pub fn new(workspace: PathBuf, store: Arc<Store>) -> Result<Arc<Self>> {
        Self::new_with_plugins_root(
            workspace,
            store,
            worldbase_plugins::worldbase_default_plugins_dir(),
        )
    }

    /// Build a hub whose plugin registry lives under `plugins_root` instead
    /// of the default `$WORLDBASE_HOME/plugins`. Tests use this so they never
    /// touch (or create) the real user plugins directory.
    pub fn new_with_plugins_root(
        workspace: PathBuf,
        store: Arc<Store>,
        plugins_root: PathBuf,
    ) -> Result<Arc<Self>> {
        Self::built(
            workspace.clone(),
            workspace,
            store,
            worldbase_tools::builtin_tools(),
            plugins_root,
        )
    }

    /// Keep project/document storage at the desktop location while discovering
    /// local skills in the folder selected by the terminal user.
    pub fn new_with_folder_workspace(
        projects: PathBuf,
        store: Arc<Store>,
        folder: PathBuf,
    ) -> Result<Arc<Self>> {
        Self::built(
            projects,
            folder,
            store,
            worldbase_tools::builtin_tools(),
            worldbase_plugins::worldbase_default_plugins_dir(),
        )
    }

    /// A hub with `tools` in place of the built-in ones, for the tests that
    /// stand in for one of them. The list is fixed once the hub exists: the
    /// LAN services hold a weak reference to it from the start, so a hub
    /// cannot be changed through `Arc::get_mut` afterwards.
    #[cfg(test)]
    pub(crate) fn with_tools(
        workspace: PathBuf,
        store: Arc<Store>,
        tools: Vec<Arc<dyn Tool>>,
    ) -> Result<Arc<Self>> {
        Self::built(
            workspace.clone(),
            workspace.clone(),
            store,
            tools,
            workspace.join("plugins"),
        )
    }

    fn built(
        workspace: PathBuf,
        skill_root: PathBuf,
        store: Arc<Store>,
        tools: Vec<Arc<dyn Tool>>,
        plugins_root: PathBuf,
    ) -> Result<Arc<Self>> {
        TOOL_RESULT_CLEANUP_ONCE.call_once(|| {
            let storage_dir = Store::default_dir().join("tool-results");
            match crate::tool_results::cleanup_expired_tool_results(&storage_dir) {
                Ok(removed) if removed > 0 => {
                    tracing::info!(removed, "cleaned expired persisted tool results");
                }
                Ok(_) => {}
                Err(error) => {
                    tracing::warn!(%error, path = %storage_dir.display(), "failed to clean persisted tool results");
                }
            }
        });
        let (event_tx, _rx) = tokio::sync::broadcast::channel(4096);
        let skills = Arc::new(SkillRegistry::new(SkillRegistry::default_dirs(&skill_root)));
        let plugins = Arc::new(
            worldbase_plugins::PluginRegistry::new(store.clone(), plugins_root)
                .map_err(|error| anyhow::anyhow!("failed to open plugin registry: {error}"))?,
        );
        let scheduler = Arc::new(Scheduler::new(store.clone()));
        let memory_queue = worldbase_memory::MemoryEmbeddingQueue::new(store.clone());
        store.warm_device();
        let application_registry = ApplicationRegistry::new(store.clone());
        application_registry.set_reserved_tool_names(
            tools
                .iter()
                .map(|tool| tool.name().to_string())
                .collect::<std::collections::HashSet<_>>(),
        );
        let host_provider: Arc<dyn worldbase_tools::ApplicationCapabilityProvider> = Arc::new(
            worldbase_tools::ElectronHostCapabilityProvider::new("worldbase.host"),
        );
        application_registry.register_builtin_apps(&tools, host_provider);
        application_registry.refresh_light_apps();
        let lan_discovery = Arc::new(worldbase_lan::DiscoveryService::new());
        let lan = Arc::new(crate::lan::Lan::new(Arc::clone(&lan_discovery)));
        let hub = Arc::new(Self {
            workspace: workspace.clone(),
            store,
            read_origins: Default::default(),
            request_annotations: Default::default(),
            memory_queue,
            skills,
            plugins,
            scheduler,
            mcp: Arc::new(McpManager::default()),
            // Electron starts the app-server with its actual `projects`
            // directory as the workspace. Project tools must use that same
            // root; resolving through Store::default_dir() would create a
            // second, invisible project catalog under WORLDBASE_HOME.
            projects: Arc::new(worldbase_project_runtime::ProjectRuntime::new(
                workspace.clone(),
            )),
            tools,
            streams: std::sync::Mutex::new(HashMap::new()),
            runs: std::sync::Mutex::new(HashMap::new()),
            shared_subagent_slots: Default::default(),
            subagent_controls: std::sync::Mutex::new(HashMap::new()),
            pending_permissions: std::sync::Mutex::new(HashMap::new()),
            group_sessions: std::sync::Mutex::new(HashMap::new()),
            lan_discovery,
            lan,
            event_tx,
            custom_provider: std::sync::Mutex::new(None),
            runtime_providers: Default::default(),
            pending_host_requests: std::sync::Mutex::new(HashMap::new()),
            application_registry,
            run_tool_catalogs: std::sync::Mutex::new(HashMap::new()),
            run_tokens: std::sync::Mutex::new(HashMap::new()),
        });
        // The LAN services reach the hub only through their bridges, and hold
        // it weakly, so they are handed it once the hub exists.
        hub.lan.attach(&hub);
        hub.refresh_managed_applications();
        Ok(hub)
    }

    /// Re-scan managed projects for `.worldbase/app-capabilities.json` and
    /// update the canonical application catalog. Invalid manifests are logged
    /// and skipped; they never become executable.
    pub fn refresh_managed_applications(&self) {
        let manifests = match self.projects.list_app_manifests() {
            Ok(manifests) => manifests,
            Err(error) => {
                tracing::warn!(%error, "failed to scan managed application manifests");
                return;
            }
        };
        let mut entries = Vec::new();
        for (project_id, manifest) in manifests {
            if manifest.runtime.kind != worldbase_protocol::types::RuntimeKind::ManagedProject {
                tracing::warn!(
                    project_id = %project_id,
                    app_id = %manifest.app.id,
                    "skipping project manifest that does not declare managed_project runtime"
                );
                continue;
            }
            let Ok(hash) = crate::application::manifest_hash(&manifest) else {
                continue;
            };
            let provider: Arc<dyn worldbase_tools::ApplicationCapabilityProvider> =
                Arc::new(worldbase_tools::ManagedAppCapabilityProvider::new(
                    self.projects.clone(),
                    project_id.clone(),
                    hash,
                ));
            // `refresh_managed_projects` keys its catalog slice by application
            // id and prunes records whose app id is absent. Scaffold apps use
            // `worldbase.local.<project_id>`, so keying by project id here
            // would immediately prune the record that was just registered.
            entries.push((manifest.app.id.clone(), manifest, provider));
        }
        if let Err(error) = self.application_registry.refresh_managed_projects(entries) {
            tracing::warn!(%error, "failed to refresh managed applications");
        }
    }

    /// Enable the managed application generated by the application scaffold so
    /// `search_tools` can discover its capabilities without a manual toggle.
    ///
    /// Enabling only touches the catalog and its persisted flag. It never
    /// starts the project runtime: capability invocation keeps using the
    /// existing `ensure_ready` auto-start path, which acquires its lease on
    /// first use. Returns `true` only when a scaffold-tagged manifest that has
    /// not declared `aiIntegration: "none"` was found and enabled.
    pub fn auto_enable_scaffold_application(&self, project_id: &str) -> bool {
        let manifest = match self.projects.app_manifest(project_id) {
            Ok(Some(manifest)) => manifest,
            Ok(None) => return false,
            Err(error) => {
                tracing::warn!(
                    %project_id,
                    %error,
                    "failed to read app manifest for scaffold auto-enable"
                );
                return false;
            }
        };
        let project_id = project_id.trim();
        let is_scaffold = manifest
            .app
            .tags
            .iter()
            .any(|tag| tag == SCAFFOLD_APPLICATION_TAG)
            || (manifest.app.id == format!("worldbase.local.{project_id}")
                && manifest.app.tags.iter().any(|tag| {
                    matches!(
                        tag.as_str(),
                        "next-crud" | "next-dashboard" | "node-api" | "blank"
                    )
                }));
        if !is_scaffold {
            return false;
        }
        if manifest.ai_integration.as_deref() == Some("none") {
            return false;
        }
        if let Err(error) = self
            .application_registry
            .set_enabled(&manifest.app.id, true)
        {
            tracing::warn!(
                %project_id,
                app_id = %manifest.app.id,
                %error,
                "failed to auto-enable scaffold application"
            );
            return false;
        }
        self.application_registry.invalidate();
        true
    }

    /// Register the catalog and token for one agent run. A stream owns at most
    /// one catalog; re-registering replaces it and drops any stale token.
    pub fn register_run_catalog(
        &self,
        stream_id: &str,
        token: &str,
        catalog: Arc<dyn ToolCatalogRuntime>,
    ) {
        let token = token.trim();
        let mut catalogs = self.run_tool_catalogs.lock().unwrap();
        let mut tokens = self.run_tokens.lock().unwrap();
        tokens.retain(|_, mapped_stream| mapped_stream != stream_id);
        catalogs.insert(stream_id.to_string(), catalog);
        if !token.is_empty() {
            tokens.insert(token.to_string(), stream_id.to_string());
        }
    }

    /// Resolve a run catalog from the short-lived token returned by chat.send.
    pub fn lookup_run_catalog(&self, token: &str) -> Option<Arc<dyn ToolCatalogRuntime>> {
        let stream_id = self.run_tokens.lock().unwrap().get(token.trim()).cloned()?;
        self.run_tool_catalogs
            .lock()
            .unwrap()
            .get(&stream_id)
            .cloned()
    }

    /// Remove the catalog and every token that resolves to this stream.
    pub fn remove_run_catalog(&self, stream_id: &str) {
        self.run_tool_catalogs.lock().unwrap().remove(stream_id);
        self.run_tokens
            .lock()
            .unwrap()
            .retain(|_, mapped_stream| mapped_stream != stream_id);
    }

    /// Resolve the token currently assigned to a stream (chat.send exposes it
    /// before the async agent loop has finished building the catalog).
    pub fn run_capability_token_for_stream(&self, stream_id: &str) -> Option<String> {
        let tokens = self.run_tokens.lock().unwrap();
        if let Some(token) = tokens.get(stream_id) {
            return Some(token.clone());
        }
        tokens
            .iter()
            .find(|(_, mapped_stream)| mapped_stream.as_str() == stream_id)
            .map(|(token, _)| token.clone())
    }

    /// 发起宿主反向请求（ask_user / page_automation），等待 host.respond。
    pub async fn host_request(
        &self,
        stream_id: &str,
        kind: &str,
        payload: serde_json::Value,
        timeout: std::time::Duration,
    ) -> anyhow::Result<serde_json::Value> {
        self.request_host_response(stream_id, kind, payload, Some(timeout))
            .await
    }

    /// The desktop owns the lifetime of a previously approved CLI process.
    /// Silence cannot distinguish a busy worker from a buffered response.
    pub(crate) async fn run_prepared_subagent(
        &self,
        stream_id: &str,
    ) -> anyhow::Result<serde_json::Value> {
        self.request_host_response(stream_id, "subagent.run", serde_json::json!({}), None)
            .await
    }

    async fn request_host_response(
        &self,
        stream_id: &str,
        kind: &str,
        payload: serde_json::Value,
        timeout: Option<std::time::Duration>,
    ) -> anyhow::Result<serde_json::Value> {
        use worldbase_protocol::event::EventKind;
        if matches!(kind, "ask_user" | "sudo_password")
            && crate::subagents::ChildControl::return_user_request(self, stream_id, kind)
        {
            anyhow::bail!("Only the main agent can request a user decision");
        }
        let request_id = uuid::Uuid::new_v4().to_string();
        let (tx, rx) = tokio::sync::oneshot::channel();
        self.pending_host_requests
            .lock()
            .unwrap()
            .insert(request_id.clone(), tx);
        // This future can be dropped when chat.abort wins a select in the
        // agent loop. Keep cleanup tied to the future's lifetime so cancelled
        // or timed-out Electron callbacks never remain in the pending map.
        let _pending_guard = PendingHostRequestGuard {
            pending: &self.pending_host_requests,
            request_id: request_id.clone(),
        };

        let frame_kind = EventKind::HostRequest {
            request_id: request_id.clone(),
            request_kind: kind.to_string(),
            payload: payload.clone(),
        };
        // Use the common publisher so direct `tool.call` host requests share
        // the same monotonic replay/deduplication contract as chat streams.
        self.emit(stream_id, frame_kind).await;

        let value = match timeout {
            Some(limit) => tokio::time::timeout(limit, rx)
                .await
                .map_err(|_| anyhow::anyhow!("host request timeout or cancelled: {kind}"))?,
            None => tokio::select! {
                biased;
                response = rx => response,
                _ = self.event_tx.closed() => anyhow::bail!("host disconnected: {kind}"),
            },
        }
        .map_err(|_| anyhow::anyhow!("host request cancelled: {kind}"))?;
        if kind == "tool.execute" && value["handoff"] == true && value["error"].is_string() {
            if let Some(child) = crate::subagents::ChildControl::lookup(self, stream_id) {
                child.hand_back(payload["name"].as_str().unwrap_or(kind));
            }
        }
        Ok(value)
    }

    /// 宿主应答入口（host.respond）。
    pub fn host_respond(&self, request_id: &str, result: serde_json::Value) -> bool {
        if let Some(tx) = self
            .pending_host_requests
            .lock()
            .unwrap()
            .remove(request_id)
        {
            let _ = tx.send(result);
            true
        } else {
            false
        }
    }

    /// 供应商集合（settings."providers"，缺省空配置）。
    pub fn providers_config(&self) -> worldbase_protocol::types::ProvidersConfig {
        self.store
            .get_setting("providers")
            .ok()
            .flatten()
            .and_then(|v| serde_json::from_value(v).ok())
            .unwrap_or_default()
    }

    /// Override provider routing for this host without changing shared settings.
    pub fn set_runtime_providers(&self, config: ProvidersConfig) {
        *self.runtime_providers.lock().unwrap() = Some(config);
    }

    pub(crate) fn runtime_providers_config(&self) -> ProvidersConfig {
        self.runtime_providers
            .lock()
            .unwrap()
            .clone()
            .unwrap_or_else(|| self.providers_config())
    }

    /// 解析当前生效的 provider 配置：active entry > 环境变量 > mock。
    pub fn active_provider_entry(&self) -> Option<worldbase_protocol::types::ProviderEntry> {
        let cfg = self.runtime_providers_config();
        let active_id = cfg.active_provider_id.clone();
        let found = cfg
            .providers
            .iter()
            .find(|p| Some(&p.id) == active_id.as_ref())
            .cloned();
        found.or_else(|| cfg.providers.into_iter().next())
    }

    /// 注入自定义 provider（优先生效）。
    pub fn set_custom_provider(&self, provider: std::sync::Arc<dyn worldbase_providers::Provider>) {
        *self.custom_provider.lock().unwrap() = Some(provider);
    }

    /// 解析当前生效的 provider。
    pub fn provider(&self) -> anyhow::Result<std::sync::Arc<dyn worldbase_providers::Provider>> {
        self.provider_for_agent(None)
            .map(|(provider, _, _)| provider)
    }

    pub(crate) fn provider_from_entry(
        &self,
        entry: &worldbase_protocol::types::ProviderEntry,
    ) -> Result<Arc<dyn worldbase_providers::Provider>> {
        // `plugin:<id>` providers are backed by an embedded Lua plugin; the
        // registry resolves and validates (enabled + capability + hooks) the
        // runtime before the provider is constructed. Every other protocol
        // keeps the existing built-in path.
        if let Some(plugin_id) = worldbase_plugins::plugin_id_from_protocol(&entry.api_protocol) {
            let plugin = self.plugins.provider_plugin(plugin_id).map_err(|error| {
                anyhow::anyhow!(
                    "plugin provider `{plugin_id}` is unavailable ({}): {}",
                    error.code_str(),
                    error.message
                )
            })?;
            return Ok(self.guard_provider(
                worldbase_providers::create_provider_from_entry_with_config(entry, Some(plugin))?,
            ));
        }
        Ok(self.guard_provider(worldbase_providers::create_provider_from_entry(entry)?))
    }

    /// 按显式 provider/model 解析（客户端快速切换优先级最高）。
    pub fn provider_by_ids(
        &self,
        provider_id: Option<&str>,
        model: Option<&str>,
    ) -> anyhow::Result<(
        std::sync::Arc<dyn worldbase_providers::Provider>,
        Option<worldbase_protocol::types::ProviderEntry>,
        Option<String>,
    )> {
        if provider_id.is_none() && model.is_none() {
            return self.provider_for_agent(None);
        }
        // A deleted or not-yet-synced route must not send this transcript
        // through whichever other provider happens to be active.
        let entry = match provider_id.filter(|id| !id.trim().is_empty()) {
            Some(id) => Some(
                self.runtime_providers_config()
                    .providers
                    .into_iter()
                    .find(|entry| entry.id == id)
                    .ok_or_else(|| anyhow::anyhow!("未找到所选供应商，请重新选择后再发送。"))?,
            ),
            None => self.active_provider_entry(),
        };
        match entry {
            Some(mut entry) => {
                if let Some(m) = model {
                    if !m.is_empty() {
                        entry.active_model = m.to_string();
                    }
                }
                let model = Some(entry.active_model.clone());
                Ok((self.provider_from_entry(&entry)?, Some(entry), model))
            }
            None => {
                let (p, entry, model) = self.provider_for_agent(None)?;
                Ok((p, entry, model))
            }
        }
    }

    /// 按会话解析 provider（agent 绑定的供应商/模型优先）。返回 (provider, entry, model)。
    pub fn provider_for_agent(
        &self,
        agent: Option<&worldbase_protocol::types::AgentDefinition>,
    ) -> anyhow::Result<(
        std::sync::Arc<dyn worldbase_providers::Provider>,
        Option<worldbase_protocol::types::ProviderEntry>,
        Option<String>,
    )> {
        if let Some(p) = self.custom_provider.lock().unwrap().clone() {
            return Ok((
                self.guard_provider(p),
                None,
                agent.and_then(|a| a.model_id.clone()),
            ));
        }
        if let Some(agent) = agent {
            if let Some(pid) = agent
                .provider_id
                .as_deref()
                .filter(|id| !id.trim().is_empty())
            {
                return self.provider_by_ids(Some(pid), agent.model_id.as_deref());
            }
        }
        let entry = self.active_provider_entry();
        let model = entry.as_ref().map(|e| e.active_model.clone());
        let provider = match &entry {
            Some(e) => self.provider_from_entry(e)?,
            None => {
                let cfg = self.provider_config();
                self.guard_provider(worldbase_providers::create_provider(&cfg)?)
            }
        };
        Ok((provider, entry, model))
    }

    /// Use the same accounting for interactive turns and tool-free requests.
    /// Returns the cost and total input including both types of cache tokens.
    pub(crate) fn record_model_usage(
        &self,
        conversation_id: Option<&str>,
        entry: Option<&worldbase_protocol::types::ProviderEntry>,
        model: &str,
        usage: &worldbase_providers::TokenUsage,
    ) -> (f64, u64) {
        let (pin, pout, pcache) = self.model_prices(entry, model);
        let input = if usage.input_includes_cache_read {
            usage.input_tokens.saturating_sub(usage.cache_read_tokens)
        } else {
            usage.input_tokens
        };
        let cost = input as f64 / 1_000_000.0 * pin
            + usage.output_tokens as f64 / 1_000_000.0 * pout
            + usage.cache_read_tokens as f64 / 1_000_000.0 * pcache
            + usage.cache_creation_tokens as f64 / 1_000_000.0 * pin;
        let total_input = usage.total_input_tokens();
        let _ = self.store.record_usage(
            conversation_id,
            entry.map(|e| e.id.as_str()),
            model,
            total_input,
            usage.output_tokens,
            usage.cache_read_tokens,
            cost,
        );
        (cost, total_input)
    }

    /// 模型单价（每 1M tokens）：输入、输出、缓存读取，按 entry 内模型匹配。
    pub fn model_prices(
        &self,
        entry: Option<&worldbase_protocol::types::ProviderEntry>,
        model: &str,
    ) -> (f64, f64, f64) {
        let Some(entry) = entry else {
            return (0.0, 0.0, 0.0);
        };
        for m in &entry.models {
            if m.id == model {
                return (m.input_price, m.output_price, m.cache_read_price);
            }
        }
        (0.0, 0.0, 0.0)
    }

    pub fn services(self: &Arc<Self>) -> ToolServices {
        let mut services = self.services_for_run(None, None, None);
        // Direct `tool.call` requests are outside an agent-run context. Give
        // them the same local-user memory scope as a normal default chat;
        // scoped chat runs replace this with their resolved policy.
        services.memory_scopes = vec![worldbase_protocol::types::MemorySearchScopeEntry {
            scope_type: "user".into(),
            scope_id: "local-user".into(),
        }];
        services
    }

    /// Build isolated tool services for a stream. The managed project catalog
    /// always remains rooted at `workspace`; Electron's folder workspace is a
    /// separate optional root used only by its `*_workspace_*` tool family.
    pub fn services_for_run(
        self: &Arc<Self>,
        folder_workspace: Option<worldbase_tools::FolderWorkspace>,
        target_project_id: Option<String>,
        allowed_mcp_server_ids: Option<Vec<String>>,
    ) -> ToolServices {
        let host = worldbase_tools::HostBridge::new();
        let hub_arc: std::sync::Arc<Hub> = self.clone();
        let channel: std::sync::Arc<dyn worldbase_tools::host_bridge::HostChannel> = hub_arc;
        host.set(channel);
        // Electron treats an omitted selection and an empty selection as
        // unrestricted. Normalize here as well so direct app-server callers
        // cannot accidentally get a stricter MCP policy than the TS harness.
        let allowed_mcp_server_ids = allowed_mcp_server_ids.and_then(|server_ids| {
            let server_ids: std::collections::HashSet<String> = server_ids
                .into_iter()
                .map(|server_id| server_id.trim().to_string())
                .filter(|server_id| !server_id.is_empty())
                .collect();
            (!server_ids.is_empty()).then(|| std::sync::Arc::new(server_ids))
        });
        ToolServices {
            workspace: self.workspace.clone(),
            folder_workspace,
            target_project_id,
            created_project_id: std::sync::Arc::new(std::sync::Mutex::new(None)),
            allowed_mcp_server_ids,
            todo_items: std::sync::Arc::new(std::sync::Mutex::new(Vec::new())),
            read_files: std::sync::Arc::new(
                std::sync::Mutex::new(std::collections::HashSet::new()),
            ),
            visible_tool_catalog: None,
            catalog_runtime: None,
            conversation_id: None,
            cross_conversation_recall: false,
            allowed_project_ids: None,
            store: self.store.clone(),
            memory_queue: Some(self.memory_queue.clone()),
            memory_scopes: Vec::new(),
            skills: self.skills.clone(),
            scheduler: self.scheduler.clone(),
            mcp: self.mcp.clone(),
            projects: self.projects.clone(),
            group_collaboration: None,
            subagent_runtime: None,
            plugins: Some(self.plugins.clone()),
            host: std::sync::Arc::new(host),
            current_stream: std::sync::Arc::new(std::sync::Mutex::new(String::new())),
            abort: None,
        }
    }

    /// 统一事件发布：写流通道（供 resume）+ 全局广播（供宿主转发）。
    pub async fn emit(&self, stream_id: &str, kind: worldbase_protocol::event::EventKind) {
        let channel = {
            let channels = self.streams.lock().unwrap();
            channels.get(stream_id).cloned()
        };
        let channel = match channel {
            Some(ch) => ch,
            None => self.register_stream(stream_id),
        };
        let seq = channel.publish(stream_id, kind.clone()).await;
        let _ = self.event_tx.send(worldbase_protocol::event::EventFrame {
            stream_id: stream_id.to_string(),
            seq,
            ts: worldbase_protocol::event::now_rfc3339(),
            kind,
        });
    }

    /// Register a stream, preserving an existing channel when nested work
    /// deliberately shares its parent's stream ID (for example a native group
    /// member). Replacing that channel loses subscribers and buffered events.
    pub fn register_stream(&self, stream_id: &str) -> Arc<StreamChannel> {
        let mut streams = self.streams.lock().unwrap();
        let channel = streams
            .entry(stream_id.to_string())
            .or_insert_with(|| {
                let live_only = stream_id.starts_with("studio-")
                    || stream_id.starts_with("worldbase-scheduler-");
                Arc::new(if live_only {
                    StreamChannel::new()
                } else {
                    StreamChannel::for_chat()
                })
            })
            .clone();
        channel.touch();
        channel
    }

    /// Remove streams that have been idle beyond `max_idle_ms` and have no
    /// active run, and cap the number of idle streams kept for replay. This
    /// bounds stream-map growth over a long desktop session while keeping a
    /// short replay window for recent chat disconnects.
    pub fn prune_idle_streams(&self, max_idle_ms: u64) -> usize {
        self.prune_idle_streams_with_limit(
            max_idle_ms,
            MAX_RETAINED_IDLE_STREAMS,
            MAX_IDLE_REPLAY_BYTES,
        )
    }

    fn prune_idle_streams_with_limit(
        &self,
        max_idle_ms: u64,
        max_idle_streams: usize,
        max_idle_bytes: usize,
    ) -> usize {
        let cutoff = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|duration| duration.as_millis().min(u64::MAX as u128) as u64)
            .unwrap_or(0)
            .saturating_sub(max_idle_ms);
        let active = self.runs.lock().unwrap();
        let mut streams = self.streams.lock().unwrap();
        let mut idle = Vec::new();
        let mut bytes = 0usize;
        for (id, channel) in streams.iter() {
            if active.contains_key(id) || channel.tx.receiver_count() > 0 {
                continue;
            }
            // Never block a publish or resume while holding the registry locks.
            let Ok(buffer) = channel.buffer.try_lock() else {
                continue;
            };
            if buffer.is_empty() && Arc::strong_count(channel) > 1 {
                // Registered before its RunHandle was installed.
                continue;
            }
            let size = buffer.retained_bytes();
            bytes = bytes.saturating_add(size);
            idle.push((id.clone(), channel.last_activity(), size));
        }
        idle.sort_unstable_by_key(|(_, last, _)| *last);
        let mut remaining = idle.len();
        let mut removed = Vec::new();
        for (id, last, size) in idle {
            if last >= cutoff && remaining <= max_idle_streams && bytes <= max_idle_bytes {
                break;
            }
            if let Some(channel) = streams.remove(&id) {
                removed.push(channel);
            }
            remaining -= 1;
            bytes -= size;
        }
        drop(streams);
        drop(active);
        // Release large replay buffers outside both registry locks.
        removed.len()
    }

    /// Remove a stream that was created for a one-shot request (for example a
    /// direct document host callback).  Chat/group streams intentionally stay
    /// registered so `chat.resume` can replay their buffered events.
    pub fn remove_stream(&self, stream_id: &str) -> bool {
        self.streams.lock().unwrap().remove(stream_id).is_some()
    }

    /// 解析当前 provider 配置：settings."provider" > 环境变量 > mock。
    pub fn provider_config(&self) -> ProviderConfig {
        if let Ok(Some(cfg)) = self.store.get_setting("provider") {
            if let Ok(cfg) = serde_json::from_value::<ProviderConfig>(cfg) {
                return cfg;
            }
        }
        // 环境变量便捷配置
        if let Ok(key) = std::env::var("ANTHROPIC_API_KEY") {
            if !key.is_empty() {
                return ProviderConfig {
                    kind: "anthropic".into(),
                    model: std::env::var("WORLDBASE_MODEL")
                        .unwrap_or_else(|_| "claude-sonnet-4-20250514".into()),
                    api_key: key,
                    base_url: std::env::var("ANTHROPIC_BASE_URL").ok(),
                };
            }
        }
        if let Ok(key) = std::env::var("OPENAI_API_KEY") {
            if !key.is_empty() {
                return ProviderConfig {
                    kind: "openai".into(),
                    model: std::env::var("WORLDBASE_MODEL").unwrap_or_else(|_| "gpt-4o".into()),
                    api_key: key,
                    base_url: std::env::var("OPENAI_BASE_URL").ok(),
                };
            }
        }
        ProviderConfig::default()
    }

    /// 按 capabilities 过滤工具集。
    pub fn tools_for(&self, caps: &Capabilities) -> Vec<Arc<dyn Tool>> {
        filter_tools(&self.tools, caps)
    }

    /// 定时任务（计划触发或立即执行）运行上下文：任务保存的 Skill 内容、
    /// MCP 白名单与工具权限模式。
    pub fn scheduled_task_context(&self, entry: &ScheduleEntry) -> ChatRunContext {
        let active_skill_contents = self
            .skills
            .active_instructions(&entry.selected_skill_ids)
            .unwrap_or_default();
        ChatRunContext {
            workspace_root: entry.workspace_root.clone(),
            read_only_workspace_roots: Some(entry.read_only_workspace_roots.clone()),
            active_skill_contents,
            active_mcp_skill_ids: worldbase_tools::remote_skills::pinned_ids(&entry.selected_skill_ids),
            // 无人值守运行：执行报告只回传 finish_task 的 task_summary（及
            // 汇总的 assistant 输出），没有用户实时阅读对话流。约束模型把
            // 完整交付内容写进 task_summary，否则报告里只剩"已完成"概述。
            system_prompt_sections: vec![
                "## 无人值守定时任务\n\
                 - 没有用户实时观看本次对话：用户唯一能看到的是 `finish_task` 工具 `task_summary` 参数的内容（执行报告的\"执行结果\"）。\n\
                 - 任务要求的完整交付内容（报告/文章/答案正文）必须完整写入 `task_summary`；不要只在普通消息里输出正文，而在 `task_summary` 里只写\"已完成/执行过程\"之类的概述。\n\
                 - 工具调用过程的叙述与验证说明只能作为 task_summary 的补充部分，不能替代交付内容本身。"
                    .to_string(),
            ],
            // Electron treats an empty saved selection as the
            // unrestricted default; a non-empty list narrows it.
            allowed_mcp_server_ids: Some(entry.selected_mcp_server_ids.clone()),
            // The saved toolPolicy covers ordinary asks. A connected desktop
            // can still present a one-shot decision for other operations.
            auto_approve_permissions: entry.tool_policy
                == worldbase_protocol::types::ScheduleToolPolicy::AutoApprove,
            ..Default::default()
        }
    }

    /// 启动后台任务：scheduler 与项目网关循环。
    pub fn start_background(self: &Arc<Self>) {
        let hub = self.clone();
        tokio::spawn(async move {
            let hub_for_due = hub.clone();
            let on_due: worldbase_scheduler::OnDue = Arc::new(move |entry| {
                let hub = hub_for_due.clone();
                Box::pin(async move {
                    let context = hub.scheduled_task_context(&entry);
                    crate::agent::run_scheduled_task_with_context(
                        hub,
                        &entry.id,
                        &entry.name,
                        &entry.task,
                        entry.provider_id.clone(),
                        entry.model_id.clone(),
                        context,
                    )
                    .await
                })
            });
            if let Err(e) = hub.scheduler.run_loop(on_due).await {
                tracing::warn!(error = %e, "scheduler loop exited");
            }
        });

        // Project processes are Rust-owned while the Electron switch selects
        // this harness. Mirror AppGateway's 30-second recovery cadence here
        // instead of tying recovery to a renderer/system-status query.
        let hub = self.clone();
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(std::time::Duration::from_secs(30));
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            // `interval` ticks immediately; consume that first tick to match
            // Electron's setInterval behavior, whose first pass is delayed.
            interval.tick().await;
            loop {
                interval.tick().await;
                if let Err(error) = hub.projects.gateway_health_check_for_ui().await {
                    tracing::warn!(error = %error, "project gateway health check failed");
                }
            }
        });

        // Completed chat streams keep a bounded replay window for a while.
        // Reclaim idle entries so repeated conversations do not accumulate
        // stream maps for the lifetime of the desktop process.
        let hub = self.clone();
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(std::time::Duration::from_secs(60));
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            interval.tick().await;
            loop {
                interval.tick().await;
                hub.prune_idle_streams(IDLE_STREAM_TTL_MS);
            }
        });
    }
}

/// Hub → HostChannel：把反向请求桥给 tools 层。
#[async_trait::async_trait]
impl worldbase_tools::host_bridge::HostChannel for Hub {
    fn supports_computer_pointer(&self, stream_id: &str) -> bool {
        self.runs.lock().unwrap().get(stream_id).is_some_and(|run| {
            run.context.computer_use_enabled
                && run.capabilities.platform == "electron"
                && run.capabilities.has("computer_pointer")
        })
    }

    fn allows_document(&self, stream_id: &str, canonical: &std::path::Path) -> bool {
        self.runs.lock().unwrap().get(stream_id).is_some_and(|run| {
            run.context
                .document_paths
                .iter()
                .any(|path| std::path::Path::new(path) == canonical)
        })
    }

    async fn request(
        &self,
        stream_id: &str,
        kind: &str,
        payload: serde_json::Value,
        timeout: std::time::Duration,
    ) -> anyhow::Result<serde_json::Value> {
        Hub::host_request(self, stream_id, kind, payload, timeout).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_disconnected_host_releases_pending_worker_execution() {
        let temp = tempfile::tempdir().unwrap();
        let store = Arc::new(Store::open(&temp.path().join("app.sqlite")).unwrap());
        let hub =
            Hub::new_with_plugins_root(temp.path().to_owned(), store, temp.path().join("plugins"))
                .unwrap();
        let events = hub.event_tx.subscribe();
        let pending = hub.run_prepared_subagent("local-worker");
        tokio::pin!(pending);
        assert!(futures::poll!(&mut pending).is_pending());
        assert_eq!(hub.pending_host_requests.lock().unwrap().len(), 1);
        drop(events);
        let error = pending.await.unwrap_err();
        assert!(error.to_string().contains("host disconnected"));
        assert!(hub.pending_host_requests.lock().unwrap().is_empty());
    }

    #[test]
    fn usage_summary_counts_inclusive_and_separate_cache_tokens_once() {
        let temp = tempfile::tempdir().unwrap();
        let store = Arc::new(Store::open(&temp.path().join("app.sqlite")).unwrap());
        let hub =
            Hub::new_with_plugins_root(temp.path().to_owned(), store, temp.path().join("plugins"))
                .unwrap();
        for (inclusive, input, created) in [(true, 100, 0), (false, 10, 20)] {
            let usage = worldbase_providers::TokenUsage {
                input_tokens: input,
                output_tokens: 7,
                cache_read_tokens: 70,
                cache_creation_tokens: created,
                input_includes_cache_read: inclusive,
            };
            let (_, total) = hub.record_model_usage(None, None, "test", &usage);
            assert_eq!(total, 100);
        }
        let summary = hub.store.usage_summary(1).unwrap();
        assert_eq!(summary.total_input_tokens, 200);
        assert_eq!(summary.total_output_tokens, 14);
        assert_eq!(summary.cache.cache_read_tokens, 140);
        assert_eq!(summary.cache.cache_tracked_input_tokens, 200);
    }

    #[test]
    fn missing_bound_relay_never_falls_back_to_another_provider() {
        let temp = tempfile::tempdir().unwrap();
        let store = Arc::new(Store::open(&temp.path().join("app.sqlite")).unwrap());
        let hub =
            Hub::new_with_plugins_root(temp.path().to_owned(), store, temp.path().join("plugins"))
                .unwrap();
        hub.store
            .set_setting(
                "providers",
                &serde_json::json!({
                    "activeProviderId": "other",
                    "providers": [{ "id": "other", "name": "Other", "apiKey": "test",
                        "baseUrl": "https://other.invalid/v1", "activeModel": "model" }]
                }),
            )
            .unwrap();
        assert_eq!(
            hub.provider_by_ids(None, None).unwrap().1.unwrap().id,
            "other"
        );
        assert!(hub.provider_by_ids(Some("deleted"), Some("model")).is_err());
        let agent = serde_json::from_value(serde_json::json!({
            "id": "assistant", "name": "Assistant", "providerId": "deleted"
        }))
        .unwrap();
        assert!(hub.provider_for_agent(Some(&agent)).is_err());
    }

    #[test]
    fn mcp_server_selection_matches_node_empty_list_semantics() {
        let workspace = std::env::temp_dir().join(format!(
            "worldbase-hub-mcp-policy-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&workspace).unwrap();
        let store = Arc::new(
            Store::open(&workspace.join("app.sqlite")).expect("open MCP policy test store"),
        );
        let hub = Hub::new_with_plugins_root(workspace.clone(), store, workspace.join("plugins"))
            .expect("create MCP policy test hub");

        assert!(hub
            .services_for_run(None, None, None)
            .allowed_mcp_server_ids()
            .is_none());
        assert!(hub
            .services_for_run(None, None, Some(vec![]))
            .allowed_mcp_server_ids()
            .is_none());
        assert!(hub
            .services_for_run(None, None, Some(vec![" ".into(), "\t".into()]))
            .allowed_mcp_server_ids()
            .is_none());

        let restricted = hub
            .services_for_run(
                None,
                None,
                Some(vec![" docs ".into(), "search".into(), "docs".into()]),
            )
            .allowed_mcp_server_ids()
            .expect("non-empty selection must restrict MCP servers");
        assert_eq!(
            restricted,
            ["docs".to_string(), "search".to_string()]
                .into_iter()
                .collect()
        );

        drop(hub);
        let _ = std::fs::remove_dir_all(workspace);
    }

    #[test]
    fn prune_idle_streams_keeps_active_runs_and_caps_idle_history() {
        let temp = tempfile::tempdir().unwrap();
        let store = Arc::new(Store::open(&temp.path().join("app.sqlite")).unwrap());
        let hub =
            Hub::new_with_plugins_root(temp.path().to_owned(), store, temp.path().join("plugins"))
                .unwrap();
        let limit = MAX_RETAINED_IDLE_STREAMS / 64;
        for index in 0..(limit * 3) {
            hub.register_stream(&format!("idle-{index}"));
            std::thread::sleep(std::time::Duration::from_millis(limit as u64));
        }
        let active_id = format!("active-{}", MAX_RETAINED_IDLE_STREAMS);
        hub.register_stream(&active_id);
        hub.runs.lock().unwrap().insert(
            active_id.clone(),
            RunHandle {
                conversation_id: "conversation-test".into(),
                abort: CancellationToken::new(),
                steering: Default::default(),
                capabilities: Capabilities::desktop(),
                interactive: true,
                agent_id: None,
                provider_id: None,
                model: None,
                context: ChatRunContext::default(),
                group_collaboration: None,
                subagent_nesting_depth: 0,
                windows_elevation_declined: false,
                approval: None,
            },
        );

        let removed = hub.prune_idle_streams_with_limit(u64::MAX, limit, usize::MAX);

        let streams = hub.streams.lock().unwrap();
        assert!(streams.contains_key(&active_id));
        assert_eq!(streams.len(), limit + 1);
        assert_eq!(removed, limit * 2);
        // The oldest idle streams are dropped first so recent replay survives.
        assert!(!streams.contains_key("idle-0"));
        assert!(streams.contains_key(&format!("idle-{}", limit * 3 - 1)));
    }

    #[tokio::test]
    async fn replay_budget_reclaims_large_idle_channels_without_disrupting_subscriptions() {
        use worldbase_protocol::event::EventKind;
        let temp = tempfile::tempdir().unwrap();
        let store = Arc::new(Store::open(&temp.path().join("app.sqlite")).unwrap());
        let hub =
            Hub::new_with_plugins_root(temp.path().to_owned(), store, temp.path().join("plugins"))
                .unwrap();
        let subscribed = hub.register_stream("subscribed");
        let mut rx = subscribed.tx.subscribe();
        let delta = || EventKind::Delta {
            text: "x".repeat(65_536),
        };
        hub.emit("subscribed", delta()).await;
        for i in 0..20 {
            hub.emit(&format!("idle-{i}"), delta()).await;
        }
        let recent = hub.register_stream("idle-0");
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        assert_eq!(recent.replay(-1).await.len(), 1);
        let budget = recent.buffer.lock().await.retained_bytes();
        assert_eq!(hub.prune_idle_streams_with_limit(u64::MAX, 128, budget), 19);
        assert_eq!(hub.streams.lock().unwrap().len(), 2);
        assert!(hub.streams.lock().unwrap().contains_key("idle-0"));
        hub.emit("subscribed", delta()).await;
        assert_eq!(rx.recv().await.unwrap().seq, 0);
        assert_eq!(rx.recv().await.unwrap().seq, 1);
        drop(rx);
        assert_eq!(hub.prune_idle_streams_with_limit(u64::MAX, 128, 0), 2);
    }
}
