//! JSON-RPC 方法名常量与能力域划分。
//!
//! 域（domain）：`core` 全端可用；`desktop` 域方法/工具在移动端握手（excludes
//! subprocess / port_binding）时被过滤。

pub const INITIALIZE: &str = "initialize";
pub const PING: &str = "ping";
pub const SHUTDOWN: &str = "shutdown";

pub const CONVERSATION_CREATE: &str = "conversation.create";
pub const CONVERSATION_ENSURE: &str = "conversation.ensure";
pub const CONVERSATION_LIST: &str = "conversation.list";
pub const CONVERSATION_MESSAGES: &str = "conversation.messages";
pub const CONVERSATION_SYNC: &str = "conversation.sync";
pub const CONVERSATION_DELETE: &str = "conversation.delete";
pub const CONVERSATION_RENAME: &str = "conversation.rename";
pub const CONVERSATION_PRUNE_CATALOG: &str = "conversation.pruneCatalog";

pub const CHAT_SEND: &str = "chat.send";
pub const CHAT_STEER: &str = "chat.steer";
pub const CHAT_RESUME: &str = "chat.resume";
pub const CHAT_ABORT: &str = "chat.abort";
/// 宿主应答权限询问。
pub const CHAT_RESPOND: &str = "chat.respond";
/// Update a live interactive chat, including its outstanding permission prompts.
pub const CHAT_SET_AUTH_MODE: &str = "chat.setAuthMode";
/// 更新进行中 run 的本地文件夹工作区根目录（如中途通过 open_workspace_tab 绑定）。
pub const CHAT_SET_WORKSPACE_ROOT: &str = "chat.setWorkspaceRoot";

pub const TOOL_LIST: &str = "tool.list";
pub const TOOL_CALL: &str = "tool.call";

pub const SETTINGS_GET: &str = "settings.get";
pub const SETTINGS_SET: &str = "settings.set";
pub const REDACTIONS_LIST: &str = "privacy.redactions.list";
pub const REDACTIONS_REVEAL: &str = "privacy.redactions.reveal";
pub const REDACTIONS_CLEAR: &str = "privacy.redactions.clear";
/// Query OS permissions from the process that owns native Computer Use.
pub const PERMISSIONS_COMPUTER_USE: &str = "permissions.computerUse";

pub const MEMORY_SEARCH: &str = "memory.search";
pub const MEMORY_ADD: &str = "memory.add";
pub const MEMORY_DELETE: &str = "memory.delete";
pub const MEMORY_INGEST: &str = "memory.ingest";
/// Electron Agent Workspace memory catalog methods.
pub const MEMORY_LIST: &str = "memory.list";
pub const MEMORY_PREFERENCES: &str = "memory.preferences";
pub const MEMORY_CONVERSATION: &str = "memory.conversation";
pub const MEMORY_SAVE: &str = "memory.save";
pub const MEMORY_PIN: &str = "memory.pin";
pub const MEMORY_COMPACT: &str = "memory.compact";
pub const MEMORY_COMPACT_WITH_MODEL: &str = "memory.compactWithModel";
pub const MEMORY_COMPACT_STATUS: &str = "memory.compactStatus";
pub const MEMORY_ORGANIZE_TRACES: &str = "memory.organizeTraces";
pub const MEMORY_PREPARE_EMBEDDING: &str = "memory.prepareEmbedding";
pub const MEMORY_CONFIGURE_EMBEDDING: &str = "memory.configureEmbedding";
pub const MEMORY_INDEX_STATUS: &str = "memory.indexStatus";

pub const SKILL_LIST: &str = "skill.list";
pub const SKILL_RUN: &str = "skill.run";

pub const SCHEDULE_LIST: &str = "schedule.list";
pub const SCHEDULE_CREATE: &str = "schedule.create";
pub const SCHEDULE_UPDATE: &str = "schedule.update";
pub const SCHEDULE_DELETE: &str = "schedule.delete";
pub const SCHEDULE_RUN: &str = "schedule.run";

/// Open a saved Agent Workspace room using its persisted roster and context.
pub const GROUP_OPEN_ROOM: &str = "group.openRoom";
pub const GROUP_CREATE: &str = "group.create";
pub const GROUP_GET: &str = "group.get";
pub const GROUP_ADD_MEMBER: &str = "group.add_member";
pub const GROUP_ADD_LOCAL_WORKER: &str = "group.add_local_worker";
pub const GROUP_REMOVE_LOCAL_WORKER: &str = "group.remove_local_worker";
pub const GROUP_UPDATE_LOCAL_WORKER: &str = "group.update_local_worker";
pub const GROUP_CLEAR_CONTEXT: &str = "group.clear_context";
pub const GROUP_RECORD_HANDOFF: &str = "group.record_handoff";
pub const GROUP_MESSAGE: &str = "group.message";
pub const GROUP_BLACKBOARD_ADD: &str = "group.blackboard.add";

/// Harness-owned UDP multicast discovery for LAN WorldBase instances.
pub const LAN_DISCOVERY_START: &str = "lan.discovery.start";
pub const LAN_DISCOVERY_UPDATE: &str = "lan.discovery.update";
pub const LAN_DISCOVERY_STOP: &str = "lan.discovery.stop";
pub const LAN_DISCOVERY_STATUS: &str = "lan.discovery.status";
pub const LAN_DISCOVERY_REFRESH: &str = "lan.discovery.refresh";

/// 实例之间的加密通道（`harness-rs/crates/lan`）。`start` 的参数是
/// `{ dataDir, instanceId, port?, bind? }`，三个都返回通道状态。
pub const LAN_CHANNEL_START: &str = "lan.channel.start";
pub const LAN_CHANNEL_STOP: &str = "lan.channel.stop";
pub const LAN_CHANNEL_STATUS: &str = "lan.channel.status";

/// 19527 局域网接口（`harness-rs/crates/lan-api`）。`start` 的参数是
/// `{ port?, bind?, authToken? }`，三个都返回接口状态。
pub const LAN_API_START: &str = "lan.api.start";
pub const LAN_API_STOP: &str = "lan.api.stop";
pub const LAN_API_STATUS: &str = "lan.api.status";

/// 局域网在线群组（`harness-rs/crates/online-groups`）的启停。其余调用是
/// `onlineGroups.<action>`：`action` 是窗口那边 IPC 通道名里的那一段，
/// 参数是位置参数组成的数组，由群组 crate 自己回答（见 `core::lan`）。
pub const ONLINE_GROUPS_START: &str = "onlineGroups.start";
pub const ONLINE_GROUPS_STOP: &str = "onlineGroups.stop";

pub const MCP_LIST: &str = "mcp.list";
pub const MCP_CALL: &str = "mcp.call";
pub const MCP_RELOAD: &str = "mcp.reload";
/// Return the Rust-owned MCP connection snapshot used by Electron Settings.
pub const MCP_STATUS: &str = "mcp.status";
pub const MCP_LOOKUP_SKILL: &str = "mcp.lookupSkill";
pub const MCP_READ_SKILL_FILE: &str = "mcp.readSkillFile";
/// Connect and rediscover one MCP server, or every enabled server.
pub const MCP_REFRESH: &str = "mcp.refresh";
/// Drop one Rust-owned MCP connection while retaining its discovered metadata.
pub const MCP_DISCONNECT: &str = "mcp.disconnect";

pub const DOC_PARSE: &str = "doc.parse";
pub const DOC_WRITE: &str = "doc.write";
/// A one-shot, tool-free rewrite of a user-selected text fragment.
pub const DOC_REWRITE: &str = "doc.rewrite";
/// Document workbench APIs shared by Electron and Flutter.  `doc.parse` is
/// retained as the legacy parser endpoint used by chat attachments; these
/// methods operate on durable imported artifacts and therefore mirror the
/// Electron preload surface one-for-one.
pub const DOC_IMPORT: &str = "doc.import";
pub const DOC_LIST: &str = "doc.list";
pub const DOC_GET: &str = "doc.get";
pub const DOC_PREVIEW_ENSURE: &str = "doc.preview.ensure";
pub const DOC_PREVIEW_READ: &str = "doc.preview.read";
pub const DOC_OPEN_ORIGINAL: &str = "doc.openOriginal";
pub const DOC_REMOVE: &str = "doc.remove";
pub const DOC_EDIT_SOURCE: &str = "doc.editSource";
/// Stage edits from an open desktop document, bound to the displayed revision.
pub const DOC_DRAFT_STAGE_EDITS: &str = "doc.draft.stageEdits";
/// AI draft lifecycle for the desktop document workbench.  Staging happens
/// through the `doc_draft` Agent tool; these methods let the desktop host
/// apply / export / discard the pending draft after the user decides.
pub const DOC_DRAFT_APPLY: &str = "doc.draft.apply";
pub const DOC_DRAFT_SAVE_AS: &str = "doc.draft.saveAs";
pub const DOC_DRAFT_DISCARD: &str = "doc.draft.discard";
pub const DOC_DRAFT_GET: &str = "doc.draft.get";
/// Durable document-selection APIs shared by Electron's document workbench
/// and the Flutter client.  The artifact itself is created by `doc.parse` or
/// the document tools; these methods only manage its user-created regions.
pub const DOC_SELECTION_LIST: &str = "doc.selection.list";
pub const DOC_SELECTION_CREATE: &str = "doc.selection.create";
pub const DOC_SELECTION_UPDATE: &str = "doc.selection.update";
pub const DOC_SELECTION_REMOVE: &str = "doc.selection.remove";
/// Build the prompt text used to inject one or more document selections into
/// an agent request.  The optional region list mirrors Electron's
/// `buildDocumentSelectionsPrompt` preload API.
pub const DOC_SELECTION_PROMPT: &str = "doc.selection.prompt";

pub const PROJECT_LIST: &str = "project.list";
pub const PROJECT_CREATE: &str = "project.create";
pub const PROJECT_DEV_START: &str = "project.dev.start";
pub const PROJECT_DEV_STOP: &str = "project.dev.stop";
pub const PROJECT_STATUS: &str = "project.status";
pub const PROJECT_GET: &str = "project.get";
pub const PROJECT_TREE: &str = "project.tree";
pub const PROJECT_FILE_READ: &str = "project.file.read";
pub const PROJECT_FILE_WRITE: &str = "project.file.write";
pub const PROJECT_META_UPDATE: &str = "project.meta.update";
pub const PROJECT_DELETE: &str = "project.delete";
pub const PROJECT_BUILD_RUN: &str = "project.build.run";
pub const PROJECT_BUILD_CLEANUP: &str = "project.build.cleanup";
pub const PROJECT_BUILD_REBUILD: &str = "project.build.rebuild";
pub const PROJECT_BUILD_NEEDS_REBUILD: &str = "project.build.needsRebuild";
pub const PROJECT_GATEWAY_SERVICE_MAP: &str = "project.gateway.serviceMap";
pub const PROJECT_GATEWAY_START_ALL: &str = "project.gateway.startAll";
pub const PROJECT_GATEWAY_STOP_ALL: &str = "project.gateway.stopAll";
pub const PROJECT_GATEWAY_SET_RESTART_POLICY: &str = "project.gateway.setRestartPolicy";
pub const PROJECT_PROCESS_SNAPSHOT: &str = "project.process.snapshot";
pub const PROJECT_PROCESS_RESTART: &str = "project.process.restart";
pub const PROJECT_PROCESS_STOP: &str = "project.process.stop";
pub const PROJECT_PROCESS_FORCE_KILL: &str = "project.process.forceKill";
pub const PROJECT_PROCESS_KILL_ORPHAN: &str = "project.process.killOrphan";
pub const PROJECT_PROCESS_CLEANUP_ORPHANS: &str = "project.process.cleanupOrphans";
pub const PROJECT_DATA_QUERY: &str = "project.data.query";
pub const PROJECT_DATA_SUMMARY: &str = "project.data.summary";
pub const PROJECT_DATA_LIST_ALL: &str = "project.data.listAll";
pub const PROJECT_DATA_QUERY_TABLE: &str = "project.data.queryTable";
pub const PROJECT_DATA_SCHEMA: &str = "project.data.schema";
pub const PROJECT_DATA_TABLES: &str = "project.data.tables";
pub const PROJECT_DATA_RECORDS_QUERY: &str = "project.data.records.query";
pub const PROJECT_DATA_RECORDS_SAVE: &str = "project.data.records.save";
pub const PROJECT_LOGS: &str = "project.logs";
/// Append a browser/application log to the Rust-owned project runtime buffer.
/// Electron uses the assigned runtime port rather than a project id because
/// console events identify the loaded local-app URL.
pub const PROJECT_LOGS_APPEND: &str = "project.logs.append";
pub const PROJECT_ANALYZE: &str = "project.analyze";
pub const PROJECT_PACKAGE_EXPORT: &str = "project.package.export";
pub const PROJECT_PACKAGE_IMPORT: &str = "project.package.import";

/// Rust-owned preview APIs for an Electron-selected folder workspace.
pub const WORKSPACE_LIST: &str = "workspace.list";
pub const WORKSPACE_READ: &str = "workspace.read";

pub const EXEC_RUN: &str = "exec.run";

// 供应商 / Agent / Studio / 分叉 / 宿主应答（对齐桌面端能力）
pub const PROVIDER_LIST: &str = "provider.list";
pub const PROVIDER_FETCH_MODELS: &str = "provider.fetchModels";
pub const PROVIDER_DETECT_PROTOCOL: &str = "provider.detectProtocol";
pub const PROVIDER_SAVE: &str = "provider.save";
pub const PROVIDER_DELETE: &str = "provider.delete";
pub const PROVIDER_SET_ACTIVE: &str = "provider.setActive";

/// Embedded Lua plugin management (installed under `$WORLDBASE_HOME/plugins`).
pub const PLUGIN_LIST: &str = "plugin.list";
pub const PLUGIN_GET: &str = "plugin.get";
pub const PLUGIN_SAVE: &str = "plugin.save";
pub const PLUGIN_VALIDATE: &str = "plugin.validate";
pub const PLUGIN_DELETE: &str = "plugin.delete";
pub const PLUGIN_SET_ENABLED: &str = "plugin.setEnabled";
pub const PLUGIN_SET_CONFIG: &str = "plugin.setConfig";
pub const PLUGIN_TEST: &str = "plugin.test";
pub const PLUGIN_LOGS: &str = "plugin.logs";

pub const AGENT_LIST: &str = "agent.list";
pub const AGENT_GET: &str = "agent.get";
pub const AGENT_SAVE: &str = "agent.save";
pub const AGENT_DELETE: &str = "agent.delete";

/// Durable Agent Workspace group catalog (distinct from the live `group.*`
/// collaboration-session methods above).
pub const AGENT_GROUP_LIST: &str = "agentGroup.list";
pub const AGENT_GROUP_GET: &str = "agentGroup.get";
pub const AGENT_GROUP_SAVE: &str = "agentGroup.save";
pub const AGENT_GROUP_DELETE: &str = "agentGroup.delete";

pub const STUDIO_GENERATE: &str = "studio.generate";
pub const STUDIO_PROMPT_OPTIMIZE: &str = "studio.prompt.optimize";
pub const STUDIO_LIST: &str = "studio.list";
pub const STUDIO_DELETE: &str = "studio.delete";
pub const STUDIO_TAG: &str = "studio.tag";
pub const STUDIO_FOLDER: &str = "studio.folder";
/// Rust-owned Image Studio library API.  The older `studio.*` methods remain
/// as compact compatibility aliases for mobile and existing integrations.
pub const STUDIO_LIBRARY_QUERY: &str = "studio.library.query";
pub const STUDIO_LIBRARY_READ: &str = "studio.library.read";
pub const STUDIO_LIBRARY_DELETE_MANY: &str = "studio.library.deleteMany";
pub const STUDIO_LIBRARY_SET_FOLDER: &str = "studio.library.setFolder";
pub const STUDIO_LIBRARY_SET_TAGS: &str = "studio.library.setTags";
pub const STUDIO_LIBRARY_LIST_FOLDERS: &str = "studio.library.listFolders";
pub const STUDIO_LIBRARY_CREATE_FOLDER: &str = "studio.library.createFolder";
pub const STUDIO_LIBRARY_RENAME_FOLDER: &str = "studio.library.renameFolder";
pub const STUDIO_LIBRARY_DELETE_FOLDER: &str = "studio.library.deleteFolder";
pub const STUDIO_LIBRARY_LIST_TAGS: &str = "studio.library.listTags";
pub const STUDIO_LIBRARY_EXPORT: &str = "studio.library.export";
/// Rust-owned workbench queue persistence/handoff APIs.  The renderer remains
/// responsible for its visual concurrency scheduler, while queue state and
/// native-agent handoff live in the selected harness.
pub const STUDIO_TASKS_LOAD: &str = "studio.tasks.load";
pub const STUDIO_TASKS_SAVE: &str = "studio.tasks.save";
pub const STUDIO_TASKS_DRAIN: &str = "studio.tasks.drain";

pub const USAGE_SUMMARY: &str = "usage.summary";

pub const LIGHTAPP_LIST: &str = "lightapp.list";
pub const LIGHTAPP_GET: &str = "lightapp.get";
pub const LIGHTAPP_SAVE: &str = "lightapp.save";
pub const LIGHTAPP_INVOKE: &str = "lightapp.invoke";
pub const LIGHTAPP_STATE: &str = "lightapp.state";
pub const LIGHTAPP_PATCH: &str = "lightapp.patch";
pub const LIGHTAPP_DELETE: &str = "lightapp.delete";

pub const CONVERSATION_FORK: &str = "conversation.fork";

pub const GROUP_INJECT: &str = "group.inject";
pub const GROUP_BOARD_UPDATE: &str = "group.board.update";

pub const SKILL_SAVE: &str = "skill.save";
pub const SKILL_DELETE: &str = "skill.delete";

/// 宿主应答反向请求。
pub const HOST_RESPOND: &str = "host.respond";

/// 反向请求（harness → 宿主）。
pub const HOST_ASK_USER: &str = "host.askUser";
pub const HOST_DIALOG: &str = "host.dialog";
pub const HOST_NOTIFY: &str = "host.notify";

/// 应用能力平台管理方法（Rust 是 canonical catalog）。
pub const APPLICATION_LIST: &str = "application.list";
pub const APPLICATION_GET: &str = "application.get";
pub const APPLICATION_SET_ENABLED: &str = "application.setEnabled";
pub const APPLICATION_REFRESH: &str = "application.refresh";
pub const APPLICATION_GRANTS_LIST: &str = "application.grants.list";
pub const APPLICATION_GRANTS_SAVE: &str = "application.grants.save";
pub const APPLICATION_GRANTS_REVOKE: &str = "application.grants.revoke";
pub const APPLICATION_AUDIT_LIST: &str = "application.audit.list";
pub const APPLICATION_SEARCH: &str = "application.search";
pub const APPLICATION_ACTIVATE: &str = "application.activate";
pub const APPLICATION_INVOKE: &str = "application.invoke";
pub const APPLICATION_HOST_STATE_CHANGED: &str = "application.host.state.changed";

/// 方法所属能力域。
pub fn method_domain(method: &str) -> &'static str {
    if is_lan_service_method(method) {
        return "desktop";
    }
    match method {
        GROUP_ADD_LOCAL_WORKER
        | GROUP_REMOVE_LOCAL_WORKER
        | GROUP_UPDATE_LOCAL_WORKER
        | GROUP_CLEAR_CONTEXT
        | LAN_DISCOVERY_START
        | LAN_DISCOVERY_UPDATE
        | LAN_DISCOVERY_STOP
        | LAN_DISCOVERY_STATUS
        | LAN_DISCOVERY_REFRESH => "desktop",
        PROJECT_LIST
        | PROJECT_CREATE
        | PROJECT_DEV_START
        | PROJECT_DEV_STOP
        | PROJECT_STATUS
        | PROJECT_GET
        | PROJECT_TREE
        | PROJECT_FILE_READ
        | PROJECT_FILE_WRITE
        | PROJECT_META_UPDATE
        | PROJECT_DELETE
        | PROJECT_BUILD_RUN
        | PROJECT_BUILD_CLEANUP
        | PROJECT_BUILD_REBUILD
        | PROJECT_BUILD_NEEDS_REBUILD
        | PROJECT_GATEWAY_SERVICE_MAP
        | PROJECT_GATEWAY_START_ALL
        | PROJECT_GATEWAY_STOP_ALL
        | PROJECT_GATEWAY_SET_RESTART_POLICY
        | PROJECT_PROCESS_SNAPSHOT
        | PROJECT_PROCESS_RESTART
        | PROJECT_PROCESS_STOP
        | PROJECT_PROCESS_FORCE_KILL
        | PROJECT_PROCESS_KILL_ORPHAN
        | PROJECT_PROCESS_CLEANUP_ORPHANS
        | PROJECT_DATA_QUERY
        | PROJECT_DATA_SUMMARY
        | PROJECT_DATA_LIST_ALL
        | PROJECT_DATA_QUERY_TABLE
        | PROJECT_DATA_SCHEMA
        | PROJECT_DATA_TABLES
        | PROJECT_DATA_RECORDS_QUERY
        | PROJECT_DATA_RECORDS_SAVE
        | PROJECT_LOGS
        | PROJECT_LOGS_APPEND
        | PROJECT_ANALYZE
        | PROJECT_PACKAGE_EXPORT
        | PROJECT_PACKAGE_IMPORT
        | WORKSPACE_LIST
        | WORKSPACE_READ
        | EXEC_RUN => "desktop",
        _ => "core",
    }
}

/// Whether `method` is one of the LAN services `core::lan` answers for: the
/// channel between instances, the 19527 interface and the online groups.
///
/// They are told apart by prefix rather than by name, because the online
/// groups take one method for each call the window makes. All of them are
/// desktop-only: they listen on the local network and act for this machine.
pub fn is_lan_service_method(method: &str) -> bool {
    method.starts_with("lan.channel.")
        || method.starts_with("lan.api.")
        || method.starts_with("onlineGroups.")
}

/// 全部客户端可调方法（用于 method not found 快速判断与握手回报）。
pub const ALL_METHODS: &[&str] = &[
    INITIALIZE,
    PING,
    SHUTDOWN,
    CONVERSATION_CREATE,
    CONVERSATION_ENSURE,
    CONVERSATION_SYNC,
    CONVERSATION_LIST,
    CONVERSATION_MESSAGES,
    CONVERSATION_DELETE,
    CONVERSATION_RENAME,
    CONVERSATION_PRUNE_CATALOG,
    CHAT_SEND,
    CHAT_STEER,
    CHAT_RESUME,
    CHAT_ABORT,
    CHAT_RESPOND,
    CHAT_SET_AUTH_MODE,
    CHAT_SET_WORKSPACE_ROOT,
    TOOL_LIST,
    TOOL_CALL,
    SETTINGS_GET,
    SETTINGS_SET,
    REDACTIONS_LIST,
    REDACTIONS_REVEAL,
    REDACTIONS_CLEAR,
    PERMISSIONS_COMPUTER_USE,
    MEMORY_SEARCH,
    MEMORY_ADD,
    MEMORY_DELETE,
    MEMORY_INGEST,
    MEMORY_LIST,
    MEMORY_PREFERENCES,
    MEMORY_CONVERSATION,
    MEMORY_PREPARE_EMBEDDING,
    MEMORY_CONFIGURE_EMBEDDING,
    MEMORY_INDEX_STATUS,
    MEMORY_SAVE,
    MEMORY_PIN,
    MEMORY_COMPACT,
    MEMORY_COMPACT_WITH_MODEL,
    MEMORY_COMPACT_STATUS,
    MEMORY_ORGANIZE_TRACES,
    SKILL_LIST,
    SKILL_RUN,
    SCHEDULE_LIST,
    SCHEDULE_CREATE,
    SCHEDULE_UPDATE,
    SCHEDULE_DELETE,
    SCHEDULE_RUN,
    GROUP_OPEN_ROOM,
    GROUP_CREATE,
    GROUP_GET,
    GROUP_ADD_MEMBER,
    GROUP_ADD_LOCAL_WORKER,
    GROUP_REMOVE_LOCAL_WORKER,
    GROUP_UPDATE_LOCAL_WORKER,
    GROUP_CLEAR_CONTEXT,
    GROUP_RECORD_HANDOFF,
    GROUP_MESSAGE,
    GROUP_BLACKBOARD_ADD,
    LAN_DISCOVERY_START,
    LAN_DISCOVERY_UPDATE,
    LAN_DISCOVERY_STOP,
    LAN_DISCOVERY_STATUS,
    LAN_DISCOVERY_REFRESH,
    LAN_CHANNEL_START,
    LAN_CHANNEL_STOP,
    LAN_CHANNEL_STATUS,
    LAN_API_START,
    LAN_API_STOP,
    LAN_API_STATUS,
    ONLINE_GROUPS_START,
    ONLINE_GROUPS_STOP,
    MCP_LIST,
    MCP_CALL,
    MCP_RELOAD,
    MCP_STATUS,
    MCP_LOOKUP_SKILL,
    MCP_READ_SKILL_FILE,
    MCP_REFRESH,
    MCP_DISCONNECT,
    DOC_PARSE,
    DOC_WRITE,
    DOC_REWRITE,
    DOC_IMPORT,
    DOC_LIST,
    DOC_GET,
    DOC_PREVIEW_ENSURE,
    DOC_PREVIEW_READ,
    DOC_OPEN_ORIGINAL,
    DOC_REMOVE,
    DOC_EDIT_SOURCE,
    DOC_DRAFT_STAGE_EDITS,
    DOC_DRAFT_APPLY,
    DOC_DRAFT_SAVE_AS,
    DOC_DRAFT_DISCARD,
    DOC_DRAFT_GET,
    DOC_SELECTION_LIST,
    DOC_SELECTION_CREATE,
    DOC_SELECTION_UPDATE,
    DOC_SELECTION_REMOVE,
    DOC_SELECTION_PROMPT,
    PROJECT_LIST,
    PROJECT_CREATE,
    PROJECT_DEV_START,
    PROJECT_DEV_STOP,
    PROJECT_STATUS,
    PROJECT_GET,
    PROJECT_TREE,
    PROJECT_FILE_READ,
    PROJECT_FILE_WRITE,
    PROJECT_META_UPDATE,
    PROJECT_DELETE,
    PROJECT_BUILD_RUN,
    PROJECT_BUILD_CLEANUP,
    PROJECT_BUILD_REBUILD,
    PROJECT_BUILD_NEEDS_REBUILD,
    PROJECT_GATEWAY_SERVICE_MAP,
    PROJECT_GATEWAY_START_ALL,
    PROJECT_GATEWAY_STOP_ALL,
    PROJECT_GATEWAY_SET_RESTART_POLICY,
    PROJECT_PROCESS_SNAPSHOT,
    PROJECT_PROCESS_RESTART,
    PROJECT_PROCESS_STOP,
    PROJECT_PROCESS_FORCE_KILL,
    PROJECT_PROCESS_KILL_ORPHAN,
    PROJECT_PROCESS_CLEANUP_ORPHANS,
    PROJECT_DATA_QUERY,
    PROJECT_DATA_SUMMARY,
    PROJECT_DATA_LIST_ALL,
    PROJECT_DATA_QUERY_TABLE,
    PROJECT_DATA_SCHEMA,
    PROJECT_DATA_TABLES,
    PROJECT_DATA_RECORDS_QUERY,
    PROJECT_DATA_RECORDS_SAVE,
    PROJECT_LOGS,
    PROJECT_LOGS_APPEND,
    PROJECT_ANALYZE,
    PROJECT_PACKAGE_EXPORT,
    PROJECT_PACKAGE_IMPORT,
    WORKSPACE_LIST,
    WORKSPACE_READ,
    EXEC_RUN,
    PROVIDER_LIST,
    PROVIDER_FETCH_MODELS,
    PROVIDER_DETECT_PROTOCOL,
    PROVIDER_SAVE,
    PROVIDER_DELETE,
    PROVIDER_SET_ACTIVE,
    PLUGIN_LIST,
    PLUGIN_GET,
    PLUGIN_SAVE,
    PLUGIN_VALIDATE,
    PLUGIN_DELETE,
    PLUGIN_SET_ENABLED,
    PLUGIN_SET_CONFIG,
    PLUGIN_TEST,
    PLUGIN_LOGS,
    AGENT_LIST,
    AGENT_GET,
    AGENT_SAVE,
    AGENT_DELETE,
    AGENT_GROUP_LIST,
    AGENT_GROUP_GET,
    AGENT_GROUP_SAVE,
    AGENT_GROUP_DELETE,
    STUDIO_GENERATE,
    STUDIO_PROMPT_OPTIMIZE,
    STUDIO_LIST,
    STUDIO_DELETE,
    STUDIO_TAG,
    STUDIO_FOLDER,
    STUDIO_LIBRARY_QUERY,
    STUDIO_LIBRARY_READ,
    STUDIO_LIBRARY_DELETE_MANY,
    STUDIO_LIBRARY_SET_FOLDER,
    STUDIO_LIBRARY_SET_TAGS,
    STUDIO_LIBRARY_LIST_FOLDERS,
    STUDIO_LIBRARY_CREATE_FOLDER,
    STUDIO_LIBRARY_RENAME_FOLDER,
    STUDIO_LIBRARY_DELETE_FOLDER,
    STUDIO_LIBRARY_LIST_TAGS,
    STUDIO_LIBRARY_EXPORT,
    STUDIO_TASKS_LOAD,
    STUDIO_TASKS_SAVE,
    STUDIO_TASKS_DRAIN,
    USAGE_SUMMARY,
    LIGHTAPP_LIST,
    LIGHTAPP_GET,
    LIGHTAPP_SAVE,
    LIGHTAPP_INVOKE,
    LIGHTAPP_STATE,
    LIGHTAPP_PATCH,
    LIGHTAPP_DELETE,
    CONVERSATION_FORK,
    GROUP_INJECT,
    GROUP_BOARD_UPDATE,
    SKILL_SAVE,
    SKILL_DELETE,
    HOST_RESPOND,
    APPLICATION_LIST,
    APPLICATION_GET,
    APPLICATION_SET_ENABLED,
    APPLICATION_REFRESH,
    APPLICATION_GRANTS_LIST,
    APPLICATION_GRANTS_SAVE,
    APPLICATION_GRANTS_REVOKE,
    APPLICATION_AUDIT_LIST,
    APPLICATION_SEARCH,
    APPLICATION_ACTIVATE,
    APPLICATION_INVOKE,
    APPLICATION_HOST_STATE_CHANGED,
];

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    #[test]
    fn all_methods_are_unique_and_non_empty() {
        assert!(ALL_METHODS.iter().all(|method| !method.trim().is_empty()));
        let unique = ALL_METHODS.iter().copied().collect::<HashSet<_>>();
        assert_eq!(unique.len(), ALL_METHODS.len(), "duplicate RPC method");
    }

    #[test]
    fn plugin_methods_are_registered_with_provider_and_skill_domain() {
        for method in [
            PLUGIN_LIST,
            PLUGIN_GET,
            PLUGIN_SAVE,
            PLUGIN_VALIDATE,
            PLUGIN_DELETE,
            PLUGIN_SET_ENABLED,
            PLUGIN_SET_CONFIG,
            PLUGIN_TEST,
            PLUGIN_LOGS,
        ] {
            assert!(ALL_METHODS.contains(&method), "{method}");
            // plugin.* shares the domain of provider.* / skill.* / application.*.
            assert_eq!(
                method_domain(method),
                method_domain(PROVIDER_LIST),
                "{method}"
            );
            assert_eq!(method_domain(method), "core", "{method}");
        }
    }

    #[test]
    fn lan_services_are_desktop_only_and_known_by_prefix() {
        for method in [
            LAN_CHANNEL_START,
            LAN_CHANNEL_STOP,
            LAN_CHANNEL_STATUS,
            LAN_API_START,
            LAN_API_STOP,
            LAN_API_STATUS,
            ONLINE_GROUPS_START,
            ONLINE_GROUPS_STOP,
            // One the window makes, which is in no list here.
            "onlineGroups.sendMessage",
        ] {
            assert_eq!(method_domain(method), "desktop", "{method}");
            assert!(is_lan_service_method(method), "{method}");
        }
        // The LAN's neighbours are not swept up with it.
        for method in [
            "lan.discovery.status",
            "group.create",
            "lan.nothing",
            "onlineGroups",
        ] {
            assert!(!is_lan_service_method(method), "{method}");
        }
        assert_eq!(method_domain("group.create"), "core");
    }
}
