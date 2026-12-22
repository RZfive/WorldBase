import type { LightAppAPI, LightAppDefinition, LightAppSummary } from '../../../shared/lightapps.js'

interface Request {
  id: number
  method: string
  args: Record<string, unknown>
}
export interface Host {
  api: LightAppAPI
  context?: unknown
  confirm: (method: string, data: unknown) => Promise<void>
  choose: (apps: LightAppSummary[], action: string) => Promise<string>
  file: () => Promise<{ name: string; text: string }>
  agent: (task: string, input: unknown) => Promise<string>
  alive: () => boolean
}

type Job = { status: 'running' | 'completed' | 'failed'; result?: unknown; error?: string }
const tasks = new Map<string, Job>()
const permission = new Map([
  ['db.all', 'db'], ['db.patch', 'db'], ['apps.call', 'apps.call'], ['agent.run', 'agent.run'],
  ['context.read', 'context.read'], ['files.read', 'files.read'], ['media.generate', 'media.generate'],
  ['network.fetch', 'network.fetch'], ['jobs.run', 'jobs.run'], ['jobs.get', 'jobs.run']
])

function field (value: unknown, max: number) {
  if (typeof value !== 'string' || value.length > max || !value.trim()) throw new Error('Invalid request field')
  return value
}

function object (value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected a JSON object')
  return value as Record<string, unknown>
}

function json (value: unknown, limit: number) {
  const data = JSON.stringify(value ?? null)
  if (data.length > limit) throw new Error('Request too large')
  return JSON.parse(data)
}

// Only a local action can be detached. No nested Agent calls, IO or other
// side effects. Receipts live for this desktop session, independent of views.
function schedule (app: LightAppDefinition, api: LightAppAPI, name: string, input: unknown) {
  if (tasks.size >= 24) {
    const oldest = [...tasks].find(([, job]) => job.status !== 'running')
    if (!oldest) throw new Error('Queue full')
    tasks.delete(oldest[0])
  }
  const jobId = crypto.randomUUID()
  const job: Job = { status: 'running' }
  tasks.set([app.id, app.version, jobId].join('/'), job)
  api.invoke(app.id, name, input, app.version).then(({ result }) => {
    job.result = result
    job.status = 'completed'
  }).catch(error => {
    job.error = String(error).slice(0, 512)
    job.status = 'failed'
  })
  return { jobId }
}

export async function dispatchLightApp (app: LightAppDefinition, raw: Request, host: Host) {
  const { api } = host
  const method = field(raw.method, 64)
  const grant = permission.get(method)
  const { id, version } = app
  if (!host.alive() || app.enabled === false || (method !== 'action' && (!grant || !app.permissions?.includes(grant)))) {
    throw new Error('Permission denied: ' + method)
  }
  const args = object(json(raw.args, 512 * 1024))
  const input = method === 'agent.run' ? {} : object(args.input ?? {})
  if (method === 'db.all') return (await api.state(id, version)).state
  if (method === 'db.patch') return (await api.patch(id, object(args.patch), version)).state
  if (method === 'action' || method === 'jobs.run') {
    const name = field(args.name, 32)
    if (!app.actions?.some(a => a.name === name)) throw new Error('Unknown action')
    if (method === 'jobs.run') return schedule(app, api, name, input)
    return (await api.invoke(id, name, input, version)).result
  }
  if (method === 'jobs.get') {
    const job = tasks.get([id, version, field(args.jobId, 64)].join('/'))
    if (!job) throw new Error('Job not found')
    return job
  }

  const approve = async (details: unknown) => {
    await host.confirm(method, details)
    if (!host.alive()) throw new Error('View closed')
    const current = (await api.get(id)).app
    if (!host.alive() || current.enabled === false || current.version !== version || !current.permissions?.includes(grant!)) {
      throw new Error('App changed or disabled')
    }
  }
  switch (method) {
    case 'agent.run': {
      const task = field(args.task, 4000)
      const data = json(args.input, 24000)
      await approve({ task, input: data })
      return host.agent(task, data)
    }
    case 'files.read':
      await approve(null)
      return host.file()
    case 'network.fetch': {
      const url = new URL(field(args.url, 2048))
      if (url.protocol !== 'https:' || url.username || url.password) throw new Error('HTTPS required')
      await approve(url.href)
      return api.fetch(id, url.href)
    }
    case 'apps.call': {
      const name = field(args.name, 32)
      let targetId = args.id
      if (targetId == null) {
        // Keep the catalog in trusted UI. A portable app need not embed
        // another installation's ID or learn which other apps are present.
        const { apps } = await api.list()
        if (!host.alive()) throw new Error('View closed')
        const matching = apps.filter(item => item.enabled !== false && item.id !== id &&
          item.actions?.some(a => a.name === name))
        targetId = await host.choose(matching, name)
        if (!host.alive() || !matching.some(app => app.id === targetId)) throw new Error('Unknown target')
      }
      const target = (await api.get(field(targetId, 128))).app
      const action = target.actions?.find(a => a.name === name)
      if (!action || target.enabled === false || id === target.id) throw new Error('Unknown target')
      await approve({ app: target.name, id: target.id, action: action.name, mutates: !!action.mutates, input })
      return (await api.invoke(target.id, action.name, input, target.version)).result
    }
    case 'media.generate': {
      const prompt = field(args.prompt, 4000)
      await approve(prompt)
      return api.generate(id, prompt)
    }
    case 'context.read': {
      const context = json(host.context, 60000)
      if (context !== null) await approve(context)
      return context
    }
    default: throw new Error('Unsupported method')
  }
}

export function connectLightApp (port: MessagePort, app: LightAppDefinition, host: Host, notify: (text: string) => void) {
  let pending = 0
  let remaining = 80
  let since = Date.now()
  port.onmessage = async ({ data }) => {
    if (!host.alive() || !data) return
    if (typeof data.error === 'string') { notify(data.error.slice(0, 500)); return }
    const id = data.id
    if (!Number.isSafeInteger(id)) return
    if (Date.now() - since > 1000) { since = Date.now(); remaining = 80 }
    if (pending >= 16 || --remaining < 0) {
      port.postMessage({ id, error: 'Rate limited' })
      return
    }
    pending++
    try {
      const value = await dispatchLightApp(app, data, host)
      if (host.alive()) port.postMessage({ id, value })
    } catch (error) {
      if (host.alive()) port.postMessage({ id, error: String(error).slice(0, 512) })
    } finally { pending-- }
  }
}
