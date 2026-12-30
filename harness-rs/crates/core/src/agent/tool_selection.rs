//! The negotiated catalog describes everything the host supports. Only an
//! authorized subset needs to occupy the model context at the start of a run.
use super::{CatalogEntry, ChatMessage, ChatRunContext, Role, RunStateLedger, RunToolCatalog};
use serde_json::Value;
use std::collections::BTreeMap;
use std::sync::Arc;
use worldbase_protocol::types::{ToolDescriptor, ToolVisibility};
use worldbase_tools::{Tool, ToolServices};

/// Keep the exact host schema, permissions and callback when a host override
/// moves between the searchable catalog and the model's active tools.
struct HostTool(ToolDescriptor);

#[async_trait::async_trait]
impl Tool for HostTool {
    fn name(&self) -> &str {
        &self.0.name
    }
    fn description(&self) -> &str {
        &self.0.description
    }
    fn input_schema(&self) -> Value {
        self.0.input_schema.clone()
    }
    fn permission(&self) -> &str {
        &self.0.permission
    }
    fn domain(&self) -> &str {
        &self.0.domain
    }
    fn risk(&self) -> Option<worldbase_protocol::types::CapabilityRisk> {
        self.0.risk
    }

    async fn execute(&self, input: Value, services: &ToolServices) -> anyhow::Result<Value> {
        let stream = services.current_stream.lock().unwrap().clone();
        services
            .host
            .request(
                &stream,
                "tool.execute",
                serde_json::json!({"name": self.name(), "args": input}),
                super::ELECTRON_HOST_TOOL_TIMEOUT,
            )
            .await
    }
}

pub(super) fn host_entry(descriptor: ToolDescriptor) -> CatalogEntry {
    CatalogEntry {
        visibility: descriptor.visibility,
        tool: Arc::new(HostTool(descriptor.clone())),
        descriptor,
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Family {
    Coding,
    Project,
    Create,
    Documents,
    Page,
    Terminal,
    OnDemand,
}

const VIDEO_TERMS: &str = "视频 生成视频 短片 video";
const AUDIO_TERMS: &str =
    "音频 生成音频 语音 朗读 配音 旁白 有声 audio voice voiceover narration speech tts";

// Explicit migration list. Tools outside it (including group handoffs and
// caller-defined tools) retain their existing visibility.
fn family(name: &str) -> Option<(Family, &'static str)> {
    use Family::*;
    Some(match name {
        "create_project" => (Create, "创建项目 新建应用 scaffold"),
        "read_project_file"
        | "list_project_files"
        | "write_project_file"
        | "edit_project_file"
        | "delete_project_file"
        | "patch_project_file"
        | "glob_search"
        | "grep_search" => (Project, "项目文件 代码搜索"),
        "get_project_logs"
        | "get_project_status"
        | "start_project_server"
        | "restart_project_server"
        | "finalize_project"
        | "rebuild_project"
        | "open_project_app" => (Project, "项目 启动 构建 日志"),
        "coding_project"
        | "coding_edit"
        | "coding_apply"
        | "coding_verify"
        | "coding_diagnose"
        | "coding_lsp"
        | "coding_fix_dependencies" => (Coding, "编码 代码 编程"),
        "run_shell_command" | "get_command_status" => (Coding, "命令 shell"),
        "doc_draft" | "doc_write" | "doc_parse" => (Documents, "文档 word excel ppt office"),
        "read_current_page"
        | "interact_current_page"
        | "fill_current_page_form"
        | "save_current_page_as_document"
        | "manage_workspace_tabs" => (Page, "网页 浏览器 页面 browser"),
        "read_active_terminal" | "write_active_terminal" => (Terminal, "终端 terminal"),
        "generate_video" => (OnDemand, VIDEO_TERMS),
        "generate_audio" => (OnDemand, AUDIO_TERMS),
        "create_scheduled_task" | "list_scheduled_tasks" | "schedule_delete" => {
            (OnDemand, "定时任务 提醒 schedule reminder")
        }
        "start_async_task" => (OnDemand, "异步任务 后台任务"),
        "create_agent" | "create_agent_group" | "list_agent_workspace_catalog" => {
            (OnDemand, "智能体 群组 agent")
        }
        "local_read_file" | "local_write_file" => (OnDemand, "本地文件"),
        "call_project_api" | "query_project_database" | "analyze_project_data" => {
            (OnDemand, "项目数据 数据库 sql")
        }
        "upgrade_project"
        | "clear_project_build_flag"
        | "project_dev_start"
        | "project_dev_stop"
        | "project_dev_restart" => (OnDemand, "项目管理 升级应用"),
        "install_skill" | "list_skills" | "run_skill" => (OnDemand, "技能 skills"),
        "mcp_call" | "mcp_list_servers" | "mcp_list_resources" | "mcp_read_resource"
        | "mcp_list_prompts" | "mcp_get_prompt" | "install_mcp_server" => (OnDemand, "mcp 服务"),
        "memory_delete" => (OnDemand, "删除记忆"),
        // Legacy aliases remain callable by exact name and explicit policies.
        "skill_list" | "skill_run" | "project_list" | "schedule_create" | "schedule_list"
        | "web_fetch" | "todo_read" | "todo_write" => (OnDemand, ""),
        _ => return None,
    })
}

fn selected(value: &Option<String>) -> bool {
    value
        .as_deref()
        .is_some_and(|value| !value.trim().is_empty())
}

fn in_scope(family: Family, context: &ChatRunContext) -> bool {
    let folder = selected(&context.workspace_root);
    let project = selected(&context.target_project_id);
    match family {
        Family::Coding => context.coding_mode || folder || project,
        Family::Project => project || (context.coding_mode && !folder),
        Family::Create => context.coding_mode && !folder && !project,
        Family::Documents => !context.document_paths.is_empty(),
        Family::Page => selected(&context.active_surface.page),
        Family::Terminal => selected(&context.active_surface.terminal),
        _ => false,
    }
}

/// A run-local index of previously always-on builtins only. Never populated
/// from a model response, an MCP server, a manifest or an unfiltered registry.
#[derive(Default)]
pub(super) struct DeferredTools(BTreeMap<String, Family>);

impl DeferredTools {
    pub(super) fn prepare(
        entries: &mut [CatalogEntry],
        context: &ChatRunContext,
        explicit: bool,
    ) -> Self {
        let mut deferred = Self::default();
        if explicit {
            return deferred;
        }
        for entry in entries {
            if entry.visibility != ToolVisibility::AlwaysOn {
                continue;
            }
            let descriptor = &mut entry.descriptor;
            let Some((family, keywords)) = family(&descriptor.name) else {
                continue;
            };
            if in_scope(family, context) {
                continue;
            }
            descriptor
                .tags
                .extend(keywords.split_whitespace().map(str::to_owned));
            descriptor.visibility = ToolVisibility::Discoverable;
            entry.visibility = ToolVisibility::Discoverable;
            deferred.0.insert(descriptor.name.clone(), family);
        }
        deferred
    }

    /// A name from existing history can be called directly, just as before
    /// deferral. Only this run's policy-checked builtins qualify.
    pub(super) fn activate_calls(
        &self,
        catalog: &RunToolCatalog,
        calls: &[(String, String, Value)],
    ) {
        let names: Vec<_> = calls
            .iter()
            .filter(|(_, name, _)| self.0.contains_key(name))
            .map(|(_, name, _)| name.clone())
            .collect();
        if !names.is_empty() {
            let _ = catalog.activate(&names);
        }
    }

    pub(super) fn activate_scene(&self, catalog: &RunToolCatalog, context: &ChatRunContext) {
        self.activate_matching(catalog, |family| in_scope(family, context));
    }

    /// A background Bot has no foreground page metadata. Allow it to locate
    /// its own tabs before opening another one. Keep the full page schema
    /// deferred until the Bot selects that surface.
    pub(super) fn activate_bot(&self, catalog: &RunToolCatalog, has_project: bool) {
        let names = [
            "manage_workspace_tabs",
            "call_project_api",
            "query_project_database",
        ]
        .into_iter()
        .filter(|name| {
            self.0.contains_key(*name) && (*name == "manage_workspace_tabs" || has_project)
        })
        .map(str::to_owned)
        .collect::<Vec<_>>();
        if !names.is_empty() {
            let _ = catalog.activate(&names);
        }
    }

    /// Surface the relevant schema before the model's first response. Only
    /// tools deferred from this run's authorized catalog can be activated.
    pub(super) fn activate_media(&self, catalog: &RunToolCatalog, text: &str) {
        let names = [
            ("generate_video", VIDEO_TERMS),
            ("generate_audio", AUDIO_TERMS),
        ]
        .into_iter()
        .filter(|(name, terms)| {
            self.0.contains_key(*name)
                && terms.split_whitespace().any(|term| {
                    if term.is_ascii() {
                        text.split(|c: char| !c.is_ascii_alphabetic())
                            .any(|word| word.eq_ignore_ascii_case(term))
                    } else {
                        text.contains(term)
                    }
                })
        })
        .map(|(name, _)| name.to_owned())
        .collect::<Vec<_>>();
        if !names.is_empty() {
            let _ = catalog.activate(&names);
        }
    }

    fn activate_matching(&self, catalog: &RunToolCatalog, matches: impl Fn(Family) -> bool) {
        let names = self
            .0
            .iter()
            .filter(|(_, family)| matches(**family))
            .map(|(name, _)| name.clone())
            .collect::<Vec<_>>();
        if !names.is_empty() {
            let _ = catalog.activate(&names);
        }
    }

    pub(super) fn after_success(&self, catalog: &RunToolCatalog, name: &str, args: &Value) {
        let family = match name {
            "select_work_mode"
                if args["mode"]
                    .as_str()
                    .is_some_and(|s| s.trim().eq_ignore_ascii_case("document")) =>
            {
                Family::Documents
            }
            "open_workspace_tab" => match args["kind"].as_str() {
                Some("browser" | "project") => Family::Page,
                Some("terminal") => Family::Terminal,
                Some("document") => Family::Documents,
                _ => return,
            },
            "open_project_app" => Family::Page,
            "manage_workspace_tabs"
                if matches!(args["action"].as_str(), Some("list" | "activate")) =>
            {
                Family::Page
            }
            "read_document" | "doc_parse" => Family::Documents,
            _ => return,
        };
        self.activate_matching(catalog, |f| f == family);
    }

    /// Replay a small working set from persisted successful results only.
    /// Checkpoints keep attempt names when the original messages have gone.
    /// No tool arguments, permissions or prompt text come from this evidence.
    pub(super) fn restore(
        &self,
        catalog: &RunToolCatalog,
        context: &ChatRunContext,
        history: &[ChatMessage],
        ledger: Option<&RunStateLedger>,
    ) {
        const MAX_RECENT: usize = 6;
        let mut turns = 0;
        let mut recent = Vec::new();
        for (index, message) in history.iter().enumerate().rev() {
            if message.role == Role::User && message.tool_results.is_empty() {
                turns += 1;
                if turns > 3 {
                    break;
                }
            }
            for result in message.tool_results.iter().rev().filter(|r| !r.is_error) {
                // Older transcripts persisted only the call ID on the result.
                // Match its own adjacent batch, since IDs can repeat across turns.
                if !result.name.is_empty() {
                    recent.push(result.name.as_str());
                } else if let Some(call) = history[..index].last().and_then(|previous| {
                    previous
                        .tool_calls
                        .iter()
                        .find(|call| call.id == result.tool_call_id)
                }) {
                    recent.push(call.name.as_str());
                }
            }
        }
        // A ledger is older than the retained transcript. Never pull it
        // forward once the working window is fully represented by history.
        let older = ledger
            .filter(|_| turns <= 3)
            .into_iter()
            .flat_map(|ledger| ledger.attempts.iter().rev().take(MAX_RECENT))
            .filter(|attempt| !attempt.outcome.is_error())
            .map(|attempt| attempt.tool.as_str());
        let mut seen = std::collections::HashSet::new();
        let names = recent
            .into_iter()
            .chain(older)
            .filter(|name| match self.0.get(*name) {
                // Never restore a mutation mode, a closed UI, a project from
                // another workspace, or a create action from a previous task.
                Some(Family::Documents) => true,
                Some(Family::OnDemand) => !matches!(
                    *name,
                    "skill_list"
                        | "skill_run"
                        | "project_list"
                        | "web_fetch"
                        | "todo_write"
                        | "todo_read"
                ),
                Some(Family::Project) => !selected(&context.workspace_root),
                _ => false,
            })
            .filter(|name| seen.insert(*name))
            .take(MAX_RECENT)
            .map(str::to_owned)
            .collect::<Vec<_>>();
        if !names.is_empty() {
            let _ = catalog.activate(&names);
        }
    }
}
