/**
 * System-prompt section and access helpers for authoring embedded Lua plugins
 * in chat. Injected only in local authoring conversations (`ai:chat` /
 * `ai:chatStream`); every other context denies `manage_plugins` as a fallback
 * even if the agent definition would otherwise allow it.
 */

export const PLUGIN_AUTHORING_PROMPT = `## Embedded Lua plugins
Users author and modify plugins in this chat. Plugins live in $WORLDBASE_HOME/plugins/<id>/ and are managed exclusively with the manage_plugins tool (never write plugin files through shell/file tools).
- A provider plugin has kind "provider", capabilities ["provider.chat"] and/or ["provider.models"], luaApiVersion 1, schemaVersion 1, an entry .lua file, and optional configSchema (object with string/number/integer/boolean/enum properties, title/description/default/enum/minimum/maximum, required[]).
- Lua sandbox: Lua 5.4 with string/table/math/utf8/coroutine/base, json.encode/json.decode, log.info/warn/error, restricted require for local .lua files. No io/os/network/file access; the Rust host performs HTTP and SSE.
- Hooks: chat_build_request(ctx) returns { method, path, headers, body } relative to the provider base_url; chat_parse_event(ctx, event) parses each SSE event ({ text_delta, thinking_delta, tool_call_deltas, finish_reason, usage, done }); chat_parse_response(ctx, body) parses non-streaming JSON/text; models_list(ctx) + models_parse(ctx, body) implement provider.models; optional classify_error(ctx, status, body_text) classifies HTTP errors. Read manage_plugins's description for request/response shapes and ctx fields.
- Workflow: inspect existing plugins with manage_plugins list/get when modifying; write complete files via validate then save (files = path → full content; plugin.json is reserved; .lua/.json/.md/.txt only). To connect a saved plugin to a provider, set the provider's apiProtocol to "plugin:<id>" with manage_providers (or tell the user to select it in Settings → Model Providers), then run manage_plugins test (offline first, then live).
- When the user asks to change a plugin that is attached to this chat as a [[plugin:<id>|<label>]] tag, that tag names the plugin to modify.`

/** Tool gated to local authoring conversations. */
export const MANAGE_PLUGINS_TOOL_NAME = 'manage_plugins'

export interface PluginAuthoringRuntimeContext {
  allowedToolNames: string[]
  deniedToolNames: string[]
}

/** Conversation flags that make plugin authoring unavailable. */
export interface PluginAuthoringGuard {
  sideChat?: boolean
  channelBindingId?: string | null
  groupId?: string | null
}

/**
 * Plugin authoring is only offered in a local main conversation: never in a
 * side chat, a channel/IM-bound conversation or a group room.
 */
export function isPluginAuthoringSurface (guard: PluginAuthoringGuard = {}): boolean {
  return !guard.sideChat && !guard.channelBindingId && !guard.groupId
}

/** Whether `manage_plugins` is available (and the authoring prompt applies). */
export function canAuthorPlugins (
  runtimeContext: PluginAuthoringRuntimeContext,
  guard: PluginAuthoringGuard = {}
): boolean {
  if (!isPluginAuthoringSurface(guard)) return false
  if (runtimeContext.deniedToolNames.includes(MANAGE_PLUGINS_TOOL_NAME)) return false
  return !runtimeContext.allowedToolNames.length ||
    runtimeContext.allowedToolNames.includes(MANAGE_PLUGINS_TOOL_NAME)
}

/**
 * Resolve the per-run plugin authoring policy: whether the prompt is injected
 * and the denied-tool list handed to the harness. Outside authoring contexts
 * `manage_plugins` is merged into the existing denied names (deduplicated).
 */
export function resolvePluginAuthoringAccess (
  runtimeContext: PluginAuthoringRuntimeContext,
  guard: PluginAuthoringGuard = {}
): { enabled: boolean; deniedToolNames: string[] } {
  const enabled = canAuthorPlugins(runtimeContext, guard)
  const denied = new Set<string>()
  for (const name of runtimeContext.deniedToolNames) {
    const trimmed = name.trim()
    if (trimmed) denied.add(trimmed)
  }
  if (!enabled) denied.add(MANAGE_PLUGINS_TOOL_NAME)
  return { enabled, deniedToolNames: [...denied] }
}
