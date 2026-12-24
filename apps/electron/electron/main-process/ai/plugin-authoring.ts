/**
 * System-prompt section and access helpers for authoring embedded Lua plugins
 * in chat. Injected only in local authoring conversations (`ai:chat` /
 * `ai:chatStream`); every other context denies `manage_plugins` as a fallback
 * even if the agent definition would otherwise allow it.
 */

// The Rust tool description carries the manifest, sandbox and hook reference.
export const PLUGIN_AUTHORING_PROMPT = `## Embedded Lua plugins
Use only manage_plugins for $WORLDBASE_HOME/plugins/<id>/, never shell/file tools. A [[plugin:<id>|<label>]] tag identifies the target. Inspect existing code with list/get. Follow the tool description for file and hook requirements.
Run validate before save, provide complete files and test offline first. Connect via manage_providers with apiProtocol "plugin:<id>" or Settings → Model providers. A live test sends a real request and needs authorization.`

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
