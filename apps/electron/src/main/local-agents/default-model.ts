import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import type { LocalAgentProfile, LocalCliModelCatalog } from '../../shared/local-agent-types.js'
import { readCodexAppServer } from './codex-sessions.js'

const execFileAsync = promisify(execFile)
const CONFIG_TIMEOUT_MS = 4000

type ModelRow = LocalCliModelCatalog['models'][number]

function object (value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function modelId (value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const model = value.trim()
  return model && model.length <= 200 && !/\s|\p{Cc}/u.test(model) ? model : undefined
}

async function readSettings (file: string): Promise<Record<string, unknown> | undefined> {
  try {
    return object(JSON.parse(await readFile(file, 'utf8')))
  } catch {
    return undefined
  }
}

function modelRow (value: unknown, label?: unknown): ModelRow[] {
  const id = modelId(value)
  return id ? [{ id, label: typeof label === 'string' ? label.trim().slice(0, 100) || id : id }] : []
}

function catalog (defaultModelId: string | undefined, models: ModelRow[]): LocalCliModelCatalog {
  const unique = new Map<string, ModelRow>()
  for (const model of models) {
    if (!unique.has(model.id)) unique.set(model.id, model)
  }
  const defaultRow = defaultModelId ? unique.get(defaultModelId) || { id: defaultModelId, label: defaultModelId } : undefined
  if (defaultRow) unique.delete(defaultRow.id)
  return { defaultModelId: defaultModelId ?? null, models: [...(defaultRow ? [defaultRow] : []), ...unique.values()] }
}

async function readClaudeModels (home: string, cwd: string | undefined, env: NodeJS.ProcessEnv): Promise<LocalCliModelCatalog> {
  const user = path.resolve(home, env.CLAUDE_CONFIG_DIR || '.claude', 'settings.json')
  const files = cwd ? [path.join(cwd, '.claude', 'settings.local.json'), path.join(cwd, '.claude', 'settings.json'), user] : [user]
  const settings = await Promise.all(files.map(readSettings))
  const configuredEnv = (key: string) => env[key] || settings.map(config => object(config?.env)?.[key]).find(value => typeof value === 'string' && value)
  const defaultModel = modelId(configuredEnv('ANTHROPIC_MODEL'))
    || settings.map(config => modelId(config?.model)).find(Boolean)
    || modelId(configuredEnv('ANTHROPIC_DEFAULT_MODEL'))
  const picker = object(settings.at(-1)?.modelPicker)
  const allowed = settings.flatMap(config => Array.isArray(config?.availableModels) ? config.availableModels : [])
  const hasAllowlist = settings.some(config => Array.isArray(config?.availableModels))
  const configured = (Array.isArray(picker?.options) ? picker.options : []).flatMap(option => {
    const row = object(option)
    const id = modelId(row?.model)
    if (!id || (hasAllowlist && !allowed.some(value => typeof value === 'string' && (id === value || id.startsWith(`${value}-`))))) return []
    return modelRow(id, row?.label)
  })
  if (picker?.replaceBuiltInOptions === true && configured.length) return catalog(defaultModel, configured)
  if (hasAllowlist) return catalog(defaultModel, [...configured, ...allowed.flatMap(id => modelRow(id))])
  const gateway = configuredEnv('ANTHROPIC_BASE_URL')
  const aliases = ['opus', 'sonnet', 'haiku'].flatMap(alias => {
    const title = `${alias[0].toUpperCase()}${alias.slice(1)}`
    return modelRow(modelId(configuredEnv(`ANTHROPIC_DEFAULT_${alias.toUpperCase()}_MODEL`)) || (!gateway ? alias : undefined), title)
  })
  return catalog(defaultModel, [...configured, ...aliases, ...modelRow(configuredEnv('ANTHROPIC_CUSTOM_MODEL_OPTION'), configuredEnv('ANTHROPIC_CUSTOM_MODEL_OPTION_NAME'))])
}

export async function readLocalCliModels (profile: LocalAgentProfile, cwd?: string, home = os.homedir(), env = process.env): Promise<LocalCliModelCatalog> {
  if (!profile.available || !profile.executablePath) return catalog(undefined, [])
  if (profile.kind === 'claude') return await readClaudeModels(home, cwd, env)
  if (profile.kind === 'codex') {
    const fromCodex = (method: string, params: Record<string, unknown>) => readCodexAppServer(profile.executablePath, cwd || home, method, params, CONFIG_TIMEOUT_MS).catch(() => undefined)
    const result = await fromCodex('config/read', { includeLayers: false, ...(cwd ? { cwd } : {}) })
    const config = object(object(result)?.config)
    const provider = modelId(config?.model_provider)
    const response = await fromCodex('model/list', { includeHidden: false, ...(provider ? { modelProvider: provider } : {}) })
    const data = object(response)?.data
    const visible = Array.isArray(data) ? data.map(object).filter(row => row && row.hidden !== true) : []
    const recommended = visible.find(row => row?.isDefault === true)
    return catalog(modelId(config?.model) || modelId(recommended?.model ?? recommended?.id), visible.flatMap(row => modelRow(row?.model ?? row?.id, row?.displayName)))
  }
  const fromOpenCode = async (args: string[]) => (await execFileAsync(profile.executablePath, [...args, '--pure'], {
      cwd: cwd || home,
      env,
      timeout: CONFIG_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
      windowsHide: true
  })).stdout
  const [config, available] = await Promise.all([
    fromOpenCode(['debug', 'config']).then(text => object(JSON.parse(text))).catch(() => undefined),
    fromOpenCode(['models']).catch(() => '')
  ])
  const enabled = (provider: string) => (!Array.isArray(config?.disabled_providers) || !config.disabled_providers.includes(provider))
    && (!Array.isArray(config?.enabled_providers) || config.enabled_providers.includes(provider))
  const models = available.split(/\r?\n/).flatMap(line => {
    const token = /^([\w.-]+)\/\S+$/u.exec(line.trim())
    return token && enabled(token[1]) ? modelRow(token[0]) : []
  })
  const configured = Object.entries(object(config?.provider) ?? {}).flatMap(([provider, info]) => {
    if (!enabled(provider)) return []
    return Object.entries(object(object(info)?.models) ?? {}).flatMap(([id, details]) => modelRow(`${provider}/${id}`, object(details)?.name))
  })
  return catalog(modelId(config?.model), [...configured, ...models])
}
