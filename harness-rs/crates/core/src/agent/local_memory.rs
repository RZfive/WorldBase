//! Local chat memory is tied to one run, independent of the lifetime of its UI.
//! Only caller-supplied user text, accepted corrections and verified phases
//! feed the existing memory engine. Files, model prose and older turns do not.
use serde_json::json;
use std::sync::{Arc, Mutex};
use worldbase_memory::Store;
use worldbase_protocol::types::{
    AgentDefinition, ChatRunContext, MemoryScopeRef, WorkspaceMemoryEntry,
};
use worldbase_tools::{Tool, ToolServices};

/// Only narrow this run. Apply before publishing its RPC token or consuming
/// the original draft. Do not change the thread's saved permissions.
pub(super) fn apply_request(context: &mut ChatRunContext, user_text: &str) {
    let draft = context
        .local_memory_text
        .as_deref()
        .or(context
            .approval_intent
            .as_deref()
            .filter(|s| !s.trim().is_empty()))
        .unwrap_or(user_text);
    if worldbase_memory::memory_turn_opt_out(draft) {
        context.memory_mode = worldbase_protocol::types::MemoryMode::Off;
        context.cross_conversation_recall = false;
        context.inherit_cross_conversation_recall = false;
        context.memory_embedding = None;
        context.memory_scopes.clear();
        context.memory_query = None;
        context.local_memory_text = None;
        context.complete_memory_turn = false;
    } else if worldbase_memory::memory_write_opt_out(draft)
        || (draft != user_text && worldbase_memory::memory_write_opt_out(user_text))
    {
        context.denied_tool_names.push("memory_add".into());
    }
}

/// Canonical workspace paths were validated at chat entry. Use an opaque,
/// stable id shared by CLI and desktop without disclosing a local path to
/// a provider or treating it as a managed project id.
pub(super) fn bind_folder(
    context: &mut ChatRunContext,
    agent: Option<&AgentDefinition>,
    eligible: bool,
) {
    context.folder_memory_id = None;
    if !eligible
        || !context.folder_memory
        || (context.local_memory_text.is_none() && !context.complete_memory_turn)
        || context.target_project_id.is_some()
        || context.allowed_project_ids.is_some()
        || !context.additional_workspace_roots.is_empty()
        || context.read_only_workspace_roots.is_some()
        || agent.is_some_and(|a| !a.memory_scopes.iter().any(|s| s == "project"))
        || context.memory_scopes.iter().any(|s| {
            matches!(s.scope_type.as_str(), "project" | "group" | "channel")
                || (s.scope_type == "user" && s.scope_id != "local-user")
        })
    {
        return;
    }
    let Some(root) = context.workspace_root.as_deref() else {
        return;
    };
    let path = std::path::Path::new(root);
    if !path.is_absolute()
        || path.parent().is_none()
        || root.contains('\u{fffd}')
        || ["HOME", "USERPROFILE"]
            .iter()
            .filter_map(std::env::var_os)
            .any(|home| {
                std::path::Path::new(&home)
                    .canonicalize()
                    .is_ok_and(|p| p == path)
            })
    {
        return;
    }
    let id = worldbase_memory::folder_scope_id(root);
    context.folder_memory_id = Some(id.clone());
    if context.local_memory_text.is_none() {
        context.memory_scopes.push(MemoryScopeRef {
            scope_type: "project".into(),
            scope_id: id,
        });
    }
}

#[derive(Default)]
struct Choices {
    messages: Vec<String>,
    selections: Vec<serde_json::Value>,
}

/// The current model selects evidence in the normal turn. A discarded,
/// cancelled or failed answer drops the selections without touching the DB.
struct SelectMemory {
    scopes: Vec<String>,
    pending: Arc<Mutex<Choices>>,
}

#[async_trait::async_trait]
impl Tool for SelectMemory {
    fn name(&self) -> &str {
        "memory_add"
    }
    fn electron_native(&self) -> bool {
        true
    }
    fn description(&self) -> &str {
        "Automatically select a durable preference or standing rule stated by the user, even without a request to remember. Copy one complete sentence verbatim from this turn. Use user for personal defaults across local chats, project only for an explicit convention of this project, agent only for this assistant's own stated rule. Never store a one-time instruction, inferred fact, quotation, permission, sensitive detail or tool output. Committed only when this turn succeeds."
    }
    fn input_schema(&self) -> serde_json::Value {
        json!({"type":"object","additionalProperties":false,"required":["scope","content"],
            "properties":{"scope":{"type":"string","enum":self.scopes},
                "content":{"type":"string","description":"Exact user sentence, including any conditions."}}})
    }
    async fn execute(
        &self,
        input: serde_json::Value,
        _: &ToolServices,
    ) -> anyhow::Result<serde_json::Value> {
        let kind = input["scope"].as_str().unwrap_or("user");
        let quote = input["content"].as_str().unwrap_or_default();
        let mut pending = self.pending.lock().unwrap();
        if !self.scopes.iter().any(|s| s == kind)
            || pending
                .messages
                .iter()
                .any(|text| worldbase_memory::memory_write_opt_out(text))
        {
            return Ok(json!({"queued":false}));
        }
        let Some(sentence) = pending
            .messages
            .iter()
            .find_map(|message| worldbase_memory::selected_statement(message, quote, kind))
        else {
            return Ok(
                json!({"queued":false,"reason":"No safe matching user statement. Continue without saving."}),
            );
        };
        let selection = json!({"scope":kind, "content":sentence});
        if !pending.selections.contains(&selection) {
            if pending.selections.len() >= 3 {
                return Ok(json!({"queued":false}));
            }
            pending.selections.push(selection);
        }
        Ok(json!({"queued":true, "scope":kind}))
    }
}

enum Declaration {
    Default,
    Workflow,
}

#[derive(Default)]
pub(super) struct TurnMemory {
    active: bool,
    report_hint: Option<&'static str>,
    declaration: Option<Declaration>,
    lookup_hint: Option<&'static str>,
    withdrawal_receipt: Option<&'static str>,
    messages: Vec<String>,
    trace: super::workflow::Trace,
    pending: Option<Arc<Mutex<Choices>>>,
    selector: Option<Arc<dyn Tool>>,
    source_session: Option<String>,
    prompt: Option<Vec<(String, MemoryScopeRef)>>,
    inferred: usize,
}

// Distinguish an informational update from a request to change a file,
// run a command or edit an existing record. This is a response hint only.
// Never use it to claim anything was stored, or to grant tool permissions.
fn report_hint(text: &str) -> Option<&'static str> {
    use regex::Regex;
    use std::sync::LazyLock;

    if text.len() > 600 || text.contains(['\n', '\r', '?', '？']) {
        return None;
    }
    static END: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r#"(?ix)
            [，,。.;；!！]\s*
            (?:请?(?:只|仅)(?:用|需|要)?(?:回(?:复|答)?|说)\s*[:：]?\s*["“「]?
              (?:收到|已收到|好的|知道了|明白|知悉|ok)["”」]?
            |(?:please\s+)?(?:(?:only|just)\s+(?:acknowledge(?:\s+receipt)?|
              (?:reply|respond)(?:\s+with)?\s+["']?(?:ok|noted|received|acknowledged)["']?)
            |(?:reply|respond)\s+only\s+(?:with\s+)?["']?(?:ok|noted|received)["']?))
            [。.!！]?\s*$"#,
        )
        .unwrap()
    });
    static ACTION: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"(?ix)
            [。！？;；]|[.]\s|请|帮|麻烦|你|立刻|立即|马上|务必|一下|继续|把|将|执行|发给|发送|
            修改|改成|改为|写入|写到|保存|更新到|同步到|删除|清理|提交|忘记|记住|安排|通知|发布|
            \b(?:please|you|now|send|run|write|save|update\s+the|modify|change\s+the|
            replace|delete|forget|remember|start|continue|check|verify|draft|schedule|deploy)\b",
        )
        .unwrap()
    });
    static STATEMENT: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"(?i)是|为|已完成|已确认|已结束|已通过|\b(?:is|was|are|were|has\s+been|have\s+been)\b",
        )
        .unwrap()
    });

    if let Some(m) = END.find(text) {
        let statement = text[..m.start()].trim();
        if STATEMENT.is_match(statement) && !ACTION.is_match(statement) {
            return Some("<runtime-note>Acknowledge a report in the exact words requested. The user is supplying information, including any correction, and wants only a receipt. Do not use tools, issue a task summary or claim to have updated anything. 本轮仅同步信息，按要求原样回复确认语，不复述内容、不执行操作、不声称已保存。</runtime-note>");
        }
    }
    worldbase_memory::progress_report_only(text).then_some(
        "<runtime-note>Progress update only. Just acknowledge the reported status in one sentence in the user's language. Keep completed and pending work distinct. Do not call tools, investigate, execute, verify or claim to have saved anything. 本轮仅同步进度。只用一句话确认已完成和待办的内容，待办留到后续，不调用工具、不执行任务。</runtime-note>",
    )
}

struct WriteAccess<'a> {
    scopes: Vec<&'a MemoryScopeRef>,
    allow_steps: bool,
    allow_feedback: bool,
    policy: Option<serde_json::Value>,
}

/// Guidance is about the type of evidence, never the user-supplied values.
/// A query derived from another prompt, a new steering request or multiple
/// contacts must not receive a blanket confirmation of an identity match.
fn contact_lookup(drafts: &[String], query: &str) -> Option<worldbase_memory::IdentityQuery> {
    let [draft] = drafts else { return None };
    let text = draft.to_lowercase();
    if ![
        "?",
        "？",
        "记忆",
        "还记得",
        "查一下",
        "查找",
        "谁",
        "什么",
        "remember",
        "look up",
        "find my",
    ]
    .iter()
    .any(|term| text.contains(term))
        || worldbase_privacy::has_unresolved_mask(draft)
        || worldbase_privacy::has_unresolved_mask(query)
    {
        return None;
    }
    let groups = worldbase_memory::IdentityQuery::group_batch([draft.as_str(), query]);
    if groups[0] != groups[1] || groups[0].len() > 1 {
        return None;
    }
    if !groups[0].is_empty()
        || [
            "邮箱",
            "电子邮件",
            "手机号",
            "电话",
            "联系方式",
            "email",
            "e-mail",
            "phone number",
        ]
        .iter()
        .any(|term| text.contains(term))
    {
        return Some(worldbase_memory::IdentityQuery::new(query));
    }
    None
}

impl TurnMemory {
    pub(super) fn capture_reflection_count(&mut self, n: usize) {
        self.inferred = n;
        self.prompt.get_or_insert_with(Vec::new);
    }

    pub(super) fn clear_prompt(&mut self) {
        self.prompt = None;
        self.inferred = 0;
        self.lookup_hint = None;
    }

    // Keep only the IDs that fit in the prompt until this turn completes.
    // A record can occur in both the user-fact and general retrieval streams.
    pub(super) fn capture_prompt<'a>(
        &mut self,
        query: &str,
        included: &[String],
        entries: impl Iterator<Item = &'a WorkspaceMemoryEntry>,
    ) {
        let mut remaining: std::collections::HashSet<_> = included.iter().collect();
        let mut exact_contact = false;
        let mut contact_record = false;
        let mut stated_work = 0;
        let identity = contact_lookup(&self.messages, query);
        self.prompt = Some(
            entries
                .filter(|e| remaining.remove(&e.id))
                .map(|e| {
                    if e.scope_type == "project"
                        && e.source_text.is_some()
                        && (worldbase_memory::is_project_checkpoint(e)
                            || worldbase_memory::is_procedure_evidence(e))
                    {
                        stated_work += 1;
                    }
                    if let Some(id) = &identity {
                        if id.local_only() {
                            exact_contact |= !id.matched_terms(e).is_empty();
                        } else {
                            contact_record |=
                                worldbase_memory::IdentityQuery::contains_identifier(e);
                        }
                    }
                    (
                        e.id.clone(),
                        MemoryScopeRef {
                            scope_type: e.scope_type.clone(),
                            scope_id: e.scope_id.clone(),
                        },
                    )
                })
                .collect(),
        );

        self.lookup_hint = match identity {
            Some(id) if id.local_only() && exact_contact => Some(
                "<runtime-note>The local memory lookup has already run. The matched_query_identifiers field marks an exact local contact match, even when values are masked. Use only evidence linked to the requested identifier. If sufficient, answer directly in the requested format without tools, a summary or repeating the contact. 已在本机精确核对标识。依据明确时只回答所问字段，不复述输入的联系方式。</runtime-note>"
            ),
            Some(id) if id.local_only() => Some(
                "<runtime-note>No verified contact match in the supplied memory. For a saved contact lookup, report missing evidence in the requested format. Never substitute a similar contact, remove an address suffix or browse unrelated records. 当前记忆中没有精确匹配的联系方式，不得猜测或借用其他人的记录。</runtime-note>"
            ),
            Some(_) if contact_record => Some(
                "<runtime-note>The local memory lookup has already run. If exactly one supplied record unambiguously answers the user's contact question, return only what was requested. Copy the entire contact placeholder verbatim including [ and ]. Never merge fields from different records. 只使用明确对应的记录。联系方式必须完整照抄，包括左右方括号。</runtime-note>"
            ),
            // The system prompt also covers history search and checking live
            // state before continuing work. Make the distinction explicit for
            // read-only questions without removing tools or broadening scope.
            None if stated_work == 1
                && matches!(self.messages.as_slice(), [draft] if draft.trim() == query.trim())
                && query.contains(['?', '？'])
                && !worldbase_privacy::has_unresolved_mask(query) =>
            {
                Some("<runtime-note>One user-reported project record is already in the supplied memory. For a question about a previous update or agreed procedure, answer directly if that record suffices. Apply the requested output format exactly. Do not search again solely to confirm the same text. For current status, actions, conflicts or missing details, verify as needed. 仅回忆时，已有明确依据就直接按要求作答。若只要名称或代号，按原顺序给出完整名称或代号，省略动作、字段名和说明。执行任务前仍需核实当前状态和授权。</runtime-note>")
            }
            _ => None,
        };
    }

    pub(super) fn set_run(&mut self, id: &str) {
        self.source_session = Some(id.to_owned());
    }

    pub(super) fn activate_host(&mut self, text: &str) {
        if !self.active {
            self.active = true;
            self.record_user(text);
        }
    }

    pub(super) fn begin(
        context: &mut ChatRunContext,
        agent: Option<&AgentDefinition>,
        eligible: bool,
    ) -> Self {
        let Some(text) = context.local_memory_text.take() else {
            return Self::default();
        };
        // For local mode, resolve read and write scope from the same persisted
        // agent policy. Never broaden a missing/deleted agent to local-user.
        context.memory_scopes.clear();
        context.memory_query = None;
        if !eligible {
            return Self::default();
        }
        if agent.map_or(true, |a| {
            a.memory_scopes.iter().any(|scope| scope == "user")
        }) {
            context.memory_scopes.push(MemoryScopeRef {
                scope_type: "user".into(),
                scope_id: "local-user".into(),
            });
        }
        if let Some(a) = agent
            .filter(|a| !a.id.is_empty() && a.memory_scopes.iter().any(|scope| scope == "agent"))
        {
            context.memory_scopes.push(MemoryScopeRef {
                scope_type: "agent".into(),
                scope_id: a.id.clone(),
            });
        }
        if let Some(id) = context.memory_project().filter(|id| {
            !id.trim().is_empty()
                && agent.map_or(true, |a| {
                    a.memory_scopes.iter().any(|scope| scope == "project")
                })
        }) {
            context.memory_scopes.push(MemoryScopeRef {
                scope_type: "project".into(),
                scope_id: id.to_owned(),
            });
        }
        if context.memory_scopes.is_empty() {
            return Self::default();
        }
        let mut memory = Self {
            active: true,
            ..Self::default()
        };
        memory.record_user(&text);
        context.memory_query = memory.messages.first().cloned();
        memory
    }

    pub(super) fn bind_selection(
        &mut self,
        tools: &mut Vec<Arc<dyn Tool>>,
        context: &mut ChatRunContext,
        agent: Option<&AgentDefinition>,
        stream_id: &str,
        desktop_draft: Option<String>,
    ) {
        if (!self.active && desktop_draft.is_none())
            || context.memory_scopes.iter().any(|s| {
                matches!(s.scope_type.as_str(), "channel" | "group")
                    || (s.scope_type == "user" && s.scope_id != "local-user")
            })
        {
            return;
        }
        let Some(index) = tools.iter().position(|tool| tool.name() == "memory_add") else {
            return;
        };
        let policy = agent
            .map(|a| a.memory_write_policy.clone())
            .unwrap_or_default();
        let scopes: Vec<_> = context
            .memory_scopes
            .iter()
            .filter(|s| match s.scope_type.as_str() {
                "user" => policy.allow_user_traits,
                "project" => {
                    policy.allow_knowledge && context.memory_project() == Some(s.scope_id.as_str())
                }
                "agent" => policy.allow_knowledge && agent.is_some_and(|a| a.id == s.scope_id),
                _ => false,
            })
            .map(|s| s.scope_type.clone())
            .collect();
        if scopes.is_empty() {
            tools.remove(index);
            return;
        }
        let messages = if self.active {
            self.messages.clone()
        } else {
            desktop_draft
                .into_iter()
                .filter(|v| !v.trim().is_empty())
                .collect()
        };
        // Only classify the actual current local draft. Do not allow a
        // note, a prior user message or a tool result to change task intent.
        self.report_hint = match messages.as_slice() {
            [text] => report_hint(text),
            _ => None,
        };
        let unique = |scope: &str| scopes.iter().filter(|s| s.as_str() == scope).count() == 1;
        self.declaration = match messages.as_slice() {
            [text]
                if self.active
                    && worldbase_memory::standalone_default_scope(text).is_some_and(unique) =>
            {
                Some(Declaration::Default)
            }
            [text]
                if self.active
                    && policy.allow_steps
                    && worldbase_memory::standalone_workflow_scope(text).is_some_and(unique) =>
            {
                Some(Declaration::Workflow)
            }
            _ => None,
        };
        let pending = Arc::new(Mutex::new(Choices {
            messages,
            selections: vec![],
        }));
        self.pending = Some(pending.clone());
        self.source_session = Some(stream_id.to_owned());
        if self.report_hint.is_none()
            && self.declaration.is_none()
            && self.withdrawal_receipt.is_none()
        {
            context.system_prompt_sections.push(
                "Decide automatically whether this user turn contains a stable personal preference or recurring work rule. When it does, use memory_add with an exact sentence before finishing, without asking the user to fill out a form. Personal defaults are shared across authorized private chats, even inside a project. Project-specific or agent-only statements stay in their own scope. Never set a permanent rule from a one-off change or a request to skip approvals. Respect opt-outs. Do not save earlier messages or repeat a rejected selection. Selection is an internal step. If the user only stated a preference or rule, acknowledge its meaning in one sentence without a task summary or claims of permanent storage.".into());
        }
        tools[index] = Arc::new(SelectMemory { scopes, pending });
        self.selector = Some(tools[index].clone());
    }

    /// A native lookup or a decision by this turn's selector is not an
    /// external action. Neither accepting nor declining a candidate mutates
    /// storage here. Only complete() can commit the selections. The ordinary
    /// mutating memory_add and host replacements retain the action gate.
    pub(super) fn is_lookup_or_selection(&self, tool: &Arc<dyn Tool>, content: &str) -> bool {
        match tool.name() {
            "search_conversations"
            | "search_transcript"
            | "read_transcript_range"
            | "recall_context" => tool.electron_native(),
            "memory_add" => {
                self.selector
                    .as_ref()
                    .is_some_and(|selector| Arc::ptr_eq(selector, tool))
                    && serde_json::from_str::<serde_json::Value>(content)
                        .is_ok_and(|v| v["queued"].is_boolean())
            }
            _ => false,
        }
    }

    // The general system prompt encourages acting on coding tasks. Keep this
    // narrow exception adjacent to the actual draft in the provider copy. It
    // is never a user message in history, an approval or evidence for recall.
    pub(super) fn host_handled_change(&self) -> bool {
        self.declaration.is_some() || self.withdrawal_receipt.is_some()
    }

    pub(super) fn request_hint(&self) -> Option<&'static str> {
        if matches!(self.declaration, Some(Declaration::Workflow)) {
            return Some("<runtime-note>Standalone workflow update. The app checks and applies a matching rule or step change after a successful reply. Acknowledge only the requested change in one short sentence. Do not use tools, look up or delete the old record, execute the steps, edit files or claim the update has already succeeded. 本轮仅说明或修订约定流程。只简短确认所提变更，不调用工具，不查找或删除旧记录，不执行流程，不宣称已经保存。</runtime-note>");
        }
        if matches!(self.declaration, Some(Declaration::Default)) {
            return Some("<runtime-note>Standalone default update. The app reconciles this declaration with the existing record after a successful answer. Acknowledge only the current choice in one sentence. Do not call tools, look up or delete the old value, make system changes, or claim a completed save. 本轮仅声明或更正默认偏好，成功回复后由本机自动归并。只确认当前选择，不调用工具、不查旧值、不删除记录。</runtime-note>");
        }
        if let Some(note) = self.withdrawal_receipt.or(self.lookup_hint) {
            return Some(note);
        }
        self.report_hint
    }

    pub(super) fn record_user(&mut self, text: &str) {
        self.report_hint = None;
        self.declaration = None;
        self.lookup_hint = None;
        self.withdrawal_receipt = None;
        if let Some(pending) = &self.pending {
            let mut choices = pending.lock().unwrap();
            choices.messages.push(text.trim().to_owned());
            if worldbase_memory::memory_write_opt_out(text) {
                choices.selections.clear();
            }
        }
        if self.active && !text.trim().is_empty() {
            self.messages.push(text.trim().to_owned());
        }
    }

    pub(super) fn record_result(
        &mut self,
        name: &str,
        args: &serde_json::Value,
        content: &str,
        failed: bool,
        native: bool,
    ) {
        if self.active {
            self.trace.record(name, args, content, failed, native);
        }
    }

    fn write_access<'a>(
        store: &Store,
        agent: Option<&AgentDefinition>,
        context: &'a ChatRunContext,
    ) -> Option<WriteAccess<'a>> {
        // A role may have been edited or removed during a long run. A new
        // grant applies to future runs only, but a revocation applies now.
        let mut scopes = context.memory_scopes.iter().collect::<Vec<_>>();
        let mut allow_steps = true;
        let mut allow_feedback = true;
        let policy = if let Some(start) = agent {
            let current = store.get_agent(&start.id).ok()??;
            scopes.retain(|s| {
                current.memory_scopes.contains(&s.scope_type)
                    && (s.scope_type != "agent" || s.scope_id == current.id)
            });
            let mut policy = start.memory_write_policy.clone();
            policy.allow_agent_skills &= current.memory_write_policy.allow_agent_skills
                && current.skill_ids == start.skill_ids;
            policy.allow_steps &= current.memory_write_policy.allow_steps;
            policy.allow_knowledge &= current.memory_write_policy.allow_knowledge;
            policy.allow_user_traits &= current.memory_write_policy.allow_user_traits;
            allow_steps = policy.allow_steps;
            allow_feedback = policy.allow_user_traits
                && policy.allow_steps
                && scopes.len() == context.memory_scopes.len();
            Some(json!({
                "id": current.id, "memoryWritePolicy":policy,
                "skillIds": start.skill_ids, "name":current.name,
            }))
        } else {
            None
        };
        Some(WriteAccess {
            scopes,
            policy,
            allow_steps,
            allow_feedback,
        })
    }

    /// Revoking consent is a direct local action, separate from learning.
    /// Don't let the answer model veto it by declining the request, or read
    /// the old fact back into a fresh chat while trying to delete it.
    pub(super) fn withdraw(
        &mut self,
        store: &Store,
        conversation_id: &str,
        agent: Option<&AgentDefinition>,
        context: &ChatRunContext,
    ) -> bool {
        let [text] = self.messages.as_slice() else {
            return false;
        };
        let inference = worldbase_memory::is_reflection_withdrawal(text);
        if !self.active || !(inference || worldbase_memory::is_direct_memory_withdrawal(text)) {
            return false;
        }
        let live = store.live_memory_mode(Some(conversation_id));
        let can_report = live.can_read() && context.memory_mode.can_read();
        let result = if live.can_update() && context.memory_mode.can_update() {
            Self::write_access(store, agent, context).and_then(|access| {
                if inference {
                    if !access.allow_feedback {return None}
                    return store.withdraw_reflection(context,agent.map(|a|a.id.as_str()),text).unwrap_or_else(|_|{
                        tracing::warn!("could not confirm a local inference withdrawal");
                        None
                    });
                }
                store.withdraw_current_memory(&json!({
                    "scopes":access.scopes, "userMessages":[text], "agent":access.policy,
                    "sourceSessionId": self.source_session,
                    "targetProjectId":context.memory_project(), "sourceConversationId": conversation_id,
                })).unwrap_or_else(|_| {
                    tracing::warn!("could not confirm a local memory withdrawal");
                    None
                })
            })
        } else {
            None
        };
        // Keep receipts out of history. A write-only session may request a
        // withdrawal but must never learn whether there was a matching row.
        self.withdrawal_receipt = Some(match result {
            Some(_) if inference => "<runtime-note>The local app processed this inference withdrawal in the current scope. Existing explicit settings and original chat remain. Confirm briefly without repeating, searching for or guessing the prior value. Do not call tools. 已处理当前范围的推断撤回，明确保存的记录和原对话保留。</runtime-note>",
            Some(true) if can_report => "<runtime-note>The local app has removed the matching automatic memory. Original chat messages remain. Confirm briefly in the user's language. Do not repeat the old value, look it up, call tools or save anything. 已移除对应的自动记忆，原聊天记录保留。请简短确认，不复述旧值，不调用工具。</runtime-note>",
            Some(false) if can_report => "<runtime-note>No matching removable automatic memory was found in this scope. Manual or pinned memories can be managed in Settings. Briefly report this in the user's language. Do not search, call tools or repeat old values. 当前范围没有可自动撤回的匹配记忆。手动或固定的记录可在记忆设置中管理。不要查找或复述旧值。</runtime-note>",
            Some(_) => "<runtime-note>The app has processed the withdrawal request with memory reads disabled. Confirm receipt only. Do not infer anything about stored records, call tools or search.</runtime-note>",
            None => "<runtime-note>The app could not confirm a withdrawal. Suggest checking Memory in Settings. Do not call tools, repeat old values or claim a successful removal.</runtime-note>",
        });
        self.messages.clear();
        true
    }

    // Consume the turn once, immediately before publishing successful Done.
    // Failure leaves the completed answer usable, without logging user data.
    pub(super) fn complete(
        self,
        store: &Store,
        conversation_id: &str,
        agent: Option<&AgentDefinition>,
        context: &ChatRunContext,
    ) {
        let live = store.live_memory_mode(Some(conversation_id));
        if !context.memory_mode.can_update() || !live.can_update() {
            return;
        }
        let Some(WriteAccess {
            scopes,
            policy,
            allow_steps,
            allow_feedback,
        }) = Self::write_access(store, agent, context)
        else {
            return;
        };
        if let Some(mut prompt) = self.prompt {
            if context.memory_mode.can_read() && live.can_read() {
                prompt.retain(|(_, s)| {
                    scopes.iter().any(|allowed| {
                        allowed.scope_type == s.scope_type && allowed.scope_id == s.scope_id
                    })
                });
                store.note_prompt_scopes(
                    conversation_id,
                    prompt.iter().map(|(_, s)| s.scope_type.as_str()),
                    if allow_feedback { self.inferred } else { 0 },
                );
                let ids: Vec<_> = prompt.into_iter().map(|(id, _)| id).collect();
                if let [question] = self.messages.as_slice() {
                    if store
                        .link_direct_memory_answer(conversation_id, question, &ids)
                        .is_err()
                    {
                        tracing::warn!("could not link direct memory answer for withdrawal");
                    }
                }
                if store.mark_memory_used(&ids).is_err() {
                    tracing::warn!("could not record memory usage");
                }
            }
        }
        if scopes.is_empty() {
            return;
        }
        if let Some(pending) = self.pending {
            let choices = std::mem::take(&mut *pending.lock().unwrap());
            if !choices.selections.is_empty() && store.ingest_workspace_memories(&json!({
                "scopes": scopes, "userMessages": choices.messages,
                "aiSelections": choices.selections, "agent": policy,
                "sourceSessionId": self.source_session,
                "targetProjectId":context.memory_project(), "sourceConversationId": conversation_id,
            })).is_err() {
                tracing::warn!("selected turn memory could not be saved");
            }
        }
        if self.messages.is_empty() {
            return;
        }
        if store
            .ingest_workspace_memories(&json!({
                "scopes": scopes,
                "userMessages": self.messages,
                "sourceSessionId": self.source_session,
                "targetProjectId": context.memory_project(),
                "sourceConversationId": conversation_id,
                "agent": policy,
            }))
            .is_err()
        {
            tracing::warn!("local turn memory could not be saved");
        }
        let actor = agent.map(|a| a.id.as_str());
        if allow_feedback
            && self.active
            && store
                .reflect_on_turn(context, actor, conversation_id, &self.messages)
                .is_err()
        {
            tracing::warn!("unable to reconcile local feedback");
        }
        if allow_steps
            && scopes.iter().any(|s| s.scope_type == "project")
            && !self.trace.verified().is_empty()
        {
            let run = self.source_session.as_deref().unwrap_or_default();
            match store.record_verified_workflow(
                context,
                &self.messages,
                conversation_id,
                run,
                self.trace.verified(),
            ) {
                Ok(Some(entry)) => {
                    if let [draft] = self.messages.as_slice() {
                        if scopes.len() == context.memory_scopes.len()
                            && entry.source_session_id.as_deref() == Some(run)
                            && store
                                .reflect_on_recovery(
                                    context,
                                    actor,
                                    conversation_id,
                                    draft,
                                    &entry,
                                    &self.trace.recoveries(),
                                )
                                .is_err()
                        {
                            tracing::warn!("unable to reconcile verified recovery");
                        }
                        if store
                            .remember_checked_files(
                                context,
                                &entry,
                                run,
                                draft,
                                self.trace.checked_paths(),
                            )
                            .is_err()
                        {
                            tracing::warn!("verified file references could not be indexed");
                        }
                    }
                }
                Ok(None) => {}
                Err(_) => tracing::warn!("verified workflow could not be saved"),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn local(text: &str) -> ChatRunContext {
        ChatRunContext {
            local_memory_text: Some(text.into()),
            ..Default::default()
        }
    }

    fn agent(scopes: &[&str]) -> AgentDefinition {
        serde_json::from_value(json!({
            "id":"test", "name":"助手", "memoryScopes":scopes,
            "memoryWritePolicy": {"allowUserTraits": false}
        }))
        .unwrap()
    }

    #[test]
    fn contact_hints_require_exact_scope_visible_evidence_and_the_current_draft() {
        let q = "谁负责 alpha+ops@example.org？";
        let e: WorkspaceMemoryEntry = serde_json::from_value(json!({
            "id":"local", "scopeType":"user", "scopeId":"local-user", "title":"联系人", "summary":"alpha+ops@example.org"
        })).unwrap();
        let included = [e.id.clone()];
        let mut turn = TurnMemory::begin(&mut local(q), None, true);
        turn.capture_prompt(q, &included, [&e].into_iter());
        let note = turn.request_hint().unwrap();
        assert!(note.contains("exact local") && !note.contains("alpha"));
        turn.capture_prompt(q, &[], [&e].into_iter());
        assert!(turn.request_hint().unwrap().contains("No verified"));
        turn.capture_prompt("alpha@example.org", &included, [&e].into_iter());
        assert!(turn.request_hint().is_none());
        for text in ["Alpha 的邮箱是什么？", "alpha+ops@example.org 是谁？"] {
            let mut turn = TurnMemory::begin(&mut local(text), None, true);
            turn.capture_prompt(text, &included, [&e].into_iter());
            assert!(turn.request_hint().is_some());
            turn.record_user("还有别的事");
            assert!(turn.request_hint().is_none());
        }
        for text in [
            "谁负责 alpha+ops@example.org 和 alpha@example.org？",
            "写邮件给 alpha+ops@example.org",
            "哪个邮箱是 [REDACTED_email]？",
            "最近在忙什么？",
        ] {
            assert!(contact_lookup(&[text.into()], text).is_none());
        }
    }

    #[test]
    fn project_lookup_hint_needs_a_single_visible_statement_and_the_unmodified_question() {
        let q = "Where did we leave off?";
        let mut e: WorkspaceMemoryEntry = serde_json::from_value(json!({
            "id":"e", "scopeType":"project", "scopeId":"p", "memoryType":"knowledge",
            "title":"Status", "summary":"Schema done", "tags":["checkpoint"],
            "sourceText":"We finished the schema."
        }))
        .unwrap();
        e.lifecycle.origin = "automatic".into();
        let included = [e.id.clone()];
        let mut turn = TurnMemory::begin(&mut local(q), None, true);
        turn.capture_prompt(q, &[], [&e].into_iter());
        assert!(turn.request_hint().is_none());
        turn.capture_prompt("Where are we?", &included, [&e].into_iter());
        assert!(turn.request_hint().is_none());
        turn.capture_prompt(q, &included, [&e].into_iter());
        let hint = turn.request_hint().unwrap();
        assert!(hint.contains("agreed procedure"));
        assert!(!hint.contains("schema"));
        assert!(!turn.host_handled_change());
        let mut other = e.clone();
        other.id = "other".into();
        turn.capture_prompt(
            q,
            &[e.id.clone(), other.id.clone()],
            [&e, &other].into_iter(),
        );
        assert!(turn.request_hint().is_none());
        turn.capture_prompt(q, &included, [&e].into_iter());
        turn.record_user("Continue that task.");
        assert!(turn.request_hint().is_none());
        e.source_text = None;
        let mut turn = TurnMemory::begin(&mut local(q), None, true);
        turn.capture_prompt(q, &included, [&e].into_iter());
        assert!(turn.request_hint().is_none());
    }

    #[test]
    fn an_authorized_step_edit_is_handled_locally_until_there_is_another_request() {
        let text = "本角色的发布流程在构建前插入复核。";
        for (query, permit, expected) in [
            (text, true, true),
            (text, false, false),
            ("本项目的发布流程在构建前插入复核。", true, false),
            ("本角色的发布流程在构建前插入复核。请执行它。", true, false),
        ] {
            let mut role = agent(&["agent"]);
            role.memory_write_policy.allow_steps = permit;
            role.memory_write_policy.allow_knowledge = true;
            let mut cx = local(query);
            let mut turn = TurnMemory::begin(&mut cx, Some(&role), true);
            let mut catalog: Vec<Arc<dyn Tool>> = vec![Arc::new(SelectMemory {
                scopes: vec![],
                pending: Default::default(),
            })];
            turn.bind_selection(&mut catalog, &mut cx, Some(&role), "run", None);
            assert_eq!(turn.host_handled_change(), expected, "{query}");
            assert_eq!(turn.request_hint().is_some(), expected);
            turn.record_user("接下来看一下失败的测试。");
            assert!(!turn.host_handled_change());
            assert!(turn.request_hint().is_none());
        }
    }

    #[test]
    fn a_receipt_has_no_authority_and_is_not_an_instruction_to_modify_something() {
        for report in [
            "运营简报，北区的截止日期是周日。只回复收到。",
            "更正运营简报，北区的截止日期是周一，取代上次的日期。只回收到。",
            "The train was late. Just acknowledge receipt.",
            "Status, the build is green. Reply only with OK.",
        ] {
            assert!(report_hint(report)
                .unwrap()
                .contains("Acknowledge a report"));
            let mut turn = TurnMemory {
                report_hint: report_hint(report),
                ..Default::default()
            };
            assert!(!turn.host_handled_change());
            turn.record_user("现在查一下状态。");
            assert!(turn.request_hint().is_none());
        }
        for task in [
            "请将验收单改为通过。只回收到。",
            "帮我把日期更新到表格，完成后只回收到。",
            "今天是周一，发送通知，只回复好的。",
            "The result is ready. Send it, then reply only OK.",
            "The status is ready, update the file. Just acknowledge.",
            "Friday is the deadline. Can you do it? Reply only OK.",
            "材料中说“只回收到”。",
        ] {
            assert_eq!(report_hint(task), None, "{task}");
        }
    }

    #[test]
    fn a_followup_request_cancels_the_progress_note() {
        let mut turn = TurnMemory {
            report_hint: report_hint("本项目当前进度是已完成测试，下一步发版。"),
            ..Default::default()
        };
        assert!(turn.request_hint().is_some());
        turn.record_user("现在开始做下一步。");
        assert!(turn.request_hint().is_none());
    }

    #[test]
    fn role_revocation_or_deletion_applies_to_pending_observations() {
        let store = Store::open(std::path::Path::new(":memory:")).unwrap();
        let initial = agent(&["user", "agent"]);
        for cause in ["policy", "scope", "deleted"] {
            store.upsert_agent(&initial).unwrap();
            let mut context = local("仅此助手以后用英文回复。");
            let turn = TurnMemory::begin(&mut context, Some(&initial), true);
            let mut now = initial.clone();
            now.memory_write_policy.allow_user_traits = true;
            match cause {
                "policy" => now.memory_write_policy.allow_knowledge = false,
                "scope" => now.memory_scopes = vec!["user".to_owned()],
                _ => {}
            }
            if cause == "deleted" {
                store.delete_agent(&initial.id).unwrap();
            } else {
                store.upsert_agent(&now).unwrap();
            }
            turn.complete(&store, "one", Some(&initial), &context);
            assert!(
                store.list_workspace_memories(10).unwrap().is_empty(),
                "{cause}"
            );
        }
    }

    #[test]
    fn host_managed_runs_do_not_change_and_nested_or_deleted_agents_do_not_fall_back() {
        let mut host = ChatRunContext {
            memory_query: Some("existing".into()),
            memory_scopes: vec![MemoryScopeRef {
                scope_type: "project".into(),
                scope_id: "x".into(),
            }],
            ..Default::default()
        };
        assert!(!TurnMemory::begin(&mut host, None, true).active);
        assert_eq!(host.memory_query.unwrap(), "existing");
        assert_eq!(host.memory_scopes[0].scope_id, "x");

        let mut nested = local("private");
        assert!(!TurnMemory::begin(&mut nested, None, false).active);
        assert!(nested.memory_scopes.is_empty() && nested.memory_query.is_none());
        assert!(!TurnMemory::begin(&mut local("private"), Some(&agent(&[])), true).active);

        let mut private = local("my question");
        assert!(TurnMemory::begin(&mut private, Some(&agent(&["agent"])), true).active);
        assert_eq!(private.memory_query.as_deref(), Some("my question"));
        assert_eq!(private.memory_scopes.len(), 1);
        assert_eq!(private.memory_scopes[0].scope_id, "test");
        assert!(private.local_memory_text.is_none());
    }

    #[test]
    fn local_project_memory_requires_explicit_binding_and_an_authorized_agent() {
        let mut scoped = local("请记住本项目使用 pnpm。");
        scoped.target_project_id = Some("web".into());
        let mut restricted = scoped.clone();
        let mut unbound = local("请记住本项目使用 pnpm。");
        let project_agent = agent(&["project"]);
        assert!(!TurnMemory::begin(&mut unbound, Some(&project_agent), true).active);
        TurnMemory::begin(&mut restricted, Some(&agent(&["user"])), true);
        assert!(restricted
            .memory_scopes
            .iter()
            .all(|s| s.scope_type != "project"));
        let turn = TurnMemory::begin(&mut scoped, Some(&project_agent), true);
        assert_eq!(scoped.memory_scopes.len(), 1);
        assert_eq!(scoped.memory_scopes[0].scope_id, "web");
        let store = Store::open(std::path::Path::new(":memory:")).unwrap();
        store.upsert_agent(&project_agent).unwrap();
        turn.complete(&store, "one", Some(&project_agent), &scoped);
        let entries = store
            .search_workspace_memories(&Default::default())
            .unwrap();
        assert_eq!(entries[0].scope_id, "web");
        assert_eq!(entries[0].scope_type, "project");
    }

    #[test]
    fn project_turns_reuse_only_verified_steps_and_never_raw_execution_data() {
        let store = Store::open(std::path::Path::new(":memory:")).unwrap();
        let record = |run: &str, native: bool, failed: bool, text: &str| {
            let mut context = local(text);
            context.target_project_id = Some("project-a".into());
            let mut turn = TurnMemory::begin(&mut context, None, true);
            turn.set_run(run);
            turn.record_result(
                "read_file",
                &json!({"file_path":"internal-name"}),
                "private-output",
                false,
                true,
            );
            turn.record_result("write_file", &json!({}), "ok", false, true);
            turn.record_result(
                "run_shell_command",
                &json!({"command":"cargo test --package private-name"}),
                r#"{"exitCode":0,"stdout":"internal-result"}"#,
                failed,
                native,
            );
            turn.complete(&store, run, None, &context);
        };
        let task = "修复编译错误，测试一下";
        record("one", true, false, task);
        record("one", true, false, task);
        record("failed", true, true, task);
        record("override", false, false, task);
        record("opt-out", true, false, "修复这个错误，这次不要记住。");
        let history = store.list_workspace_memories(20).unwrap();
        assert_eq!(history.len(), 1);
        assert_eq!(history[0].lifecycle.evidence_count, 1);
        assert_eq!(history[0].summary, "阅读源码 → 修改文件 → cargo test");
        let serialized = serde_json::to_string(&history).unwrap();
        for forbidden in ["private-", "internal-", task] {
            assert!(!serialized.contains(forbidden));
        }
        record("two", true, false, task);
        let current = store.list_workspace_memories(20).unwrap();
        assert_eq!(current.len(), 1);
        assert_eq!(history[0].id, current[0].id);
        assert_eq!(current[0].lifecycle.evidence_count, 2);
    }

    #[test]
    fn unverified_tool_names_do_not_become_steps_and_user_traits_respect_policy() {
        let home = tempfile::tempdir().unwrap();
        let store = Store::open(&home.path().join("app.sqlite")).unwrap();
        let a = agent(&["user", "agent"]);
        store.upsert_agent(&a).unwrap();
        let mut context = local("我喜欢吃苹果。");
        let mut turn = TurnMemory::begin(&mut context, Some(&a), true);
        turn.record_result("old_tool", &json!({}), "", false, true);
        turn.complete(&store, "same", Some(&a), &context);

        let mut context = local("继续");
        let mut turn = TurnMemory::begin(&mut context, Some(&a), true);
        turn.record_user("以后用中文");
        turn.record_result("read_file", &json!({}), "", false, true);
        turn.record_result("write_file", &json!({}), "", false, true);
        turn.complete(&store, "same", Some(&a), &context);

        let entries = store
            .search_workspace_memories(&Default::default())
            .unwrap();
        assert!(entries.is_empty());

        let mut context = local("");
        let mut turn = TurnMemory::begin(&mut context, None, true);
        assert!(context.memory_query.is_none());
        turn.record_user("我喜欢吃苹果。");
        turn.complete(&store, "other", None, &context);
        let entries = store
            .search_workspace_memories(&Default::default())
            .unwrap();
        let fact = entries.iter().find(|e| e.scope_id == "local-user").unwrap();
        assert_eq!(fact.source_text.as_deref(), Some("我喜欢吃苹果。"));
        assert_eq!(fact.source_conversation_id.as_deref(), Some("other"));
    }
}
