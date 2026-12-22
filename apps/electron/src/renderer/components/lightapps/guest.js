// Runs in an opaque origin. The sole transport is this document's private
// MessagePort. No host object, authentication token or filesystem path.
;(() => {
  const transport = new MessageChannel()
  const pending = new Map()
  let sequence = 0
  const post = transport.port1.postMessage.bind(transport.port1)
  const call = (method, args = {}) => new Promise((resolve, reject) => {
    const id = ++sequence
    if (pending.size >= 16) return reject(new Error('Too many pending calls'))
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new Error('Request timed out'))
    }, 240000)
    pending.set(id, { resolve, reject, timer })
    try {
      post({ id, method, args: JSON.parse(JSON.stringify(args)) })
    } catch (error) {
      clearTimeout(timer)
      pending.delete(id)
      reject(error)
    }
  })
  transport.port1.onmessage = ({ data }) => {
    if (data.theme) {
      document.documentElement.dataset.theme = data.theme
      document.documentElement.style.colorScheme = data.theme
      for (const [name, value] of Object.entries(data.vars)) document.documentElement.style.setProperty(name, value)
      return
    }
    const task = pending.get(data.id)
    if (!task) return
    clearTimeout(task.timer)
    pending.delete(data.id)
    if (data.error) task.reject(new Error(data.error))
    else task.resolve(data.value)
  }
  const db = {
    all: () => call('db.all'),
    get: async key => (await db.all())[key],
    patch: patch => call('db.patch', { patch }),
    set: (key, value) => db.patch({ [key]: value })
  }
  window.wb = Object.freeze({
    db,
    actions: { invoke: (name, input = {}) => call('action', { name, input }) },
    agent: { run: ({ task, input }) => call('agent.run', { task, input }) },
    context: { read: () => call('context.read') },
    files: { read: () => call('files.read') },
    apps: {
      call: (id, name, input = {}) => call('apps.call', { id, name, input }),
      request: (name, input = {}) => call('apps.call', { name, input })
    },
    network: { fetch: url => call('network.fetch', { url }) },
    media: { generate: ({ prompt }) => call('media.generate', { prompt }) },
    jobs: {
      run: (name, input = {}) => call('jobs.run', { name, input }),
      get: jobId => call('jobs.get', { jobId })
    }
  })
  window.addEventListener('error', e => post({ error: String(e.message).slice(0, 500) }))
  window.addEventListener('unhandledrejection', e => post({ error: String(e.reason).slice(0, 500) }))
  parent.postMessage({ type: 'wb-lightapp-ready', nonce: document.currentScript.dataset.nonce }, '*', [transport.port2])
})()
