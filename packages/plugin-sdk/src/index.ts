export interface PluginManifest {
  readonly id: string
  readonly apiVersion: 1
}

export interface PluginAgentProfile {
  readonly systemPrompt: string
}

export interface PluginAgentTool<Context = never> {
  readonly id: string
  readonly description?: string
  readonly validate: (input: unknown, context: Context) => { readonly ok: boolean }
}

export interface PluginAgentContribution {
  readonly profiles: Readonly<Record<string, PluginAgentProfile>>
  readonly tools?: readonly PluginAgentTool[]
}

export interface BuiltinPlugin {
  readonly manifest: PluginManifest
  readonly agent?: PluginAgentContribution
}

export interface RendererPlugin<Renderer> extends BuiltinPlugin {
  readonly renderer: Renderer
}

export function createPluginRegistry<Plugin extends BuiltinPlugin> (plugins: readonly Plugin[]) {
  const entries = Object.freeze([...plugins])
  const pluginsById = new Map<string, Plugin>()
  const profilesByMode = new Map<string, PluginAgentProfile>()

  for (const plugin of entries) {
    const { id, apiVersion } = plugin.manifest
    if (apiVersion !== 1) throw new Error(`Unsupported API version for plugin ${id}: ${apiVersion}`)
    if (!id || id.trim() !== id) throw new Error('Invalid plugin ID')
    if (pluginsById.has(id)) throw new Error(`Duplicate plugin ID: ${id}`)
    pluginsById.set(id, plugin)

    if (!plugin.agent) continue
    for (const [mode, profile] of Object.entries(plugin.agent.profiles)) {
      if (!mode || mode.trim() !== mode || mode === 'quick' || mode === 'detailed') {
        throw new Error(`Invalid plugin Agent mode: ${JSON.stringify(mode)}`)
      }
      if (profilesByMode.has(mode)) throw new Error(`Duplicate plugin Agent mode: ${mode}`)
      profilesByMode.set(mode, profile)
    }
  }

  return {
    get: (id: string) => pluginsById.get(id),
    list: () => entries,
    getAgentProfile: (mode: string) => profilesByMode.get(mode)
  }
}
