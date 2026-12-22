// Tiny, independent MCP peer. Keep stdout exclusively for the JSON-RPC stream.
import { createHash } from 'node:crypto'
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const files = new Map()
function publish (base, description) {
  const frontmatter = { name: 'review', description }
  const resources = []
  function file (path, text, servedText = text) {
    const uri = base + '/' + path
    files.set(uri, servedText)
    resources.push({ uri, size: Buffer.byteLength(text), digest: 'sha256:' + createHash('sha256').update(text).digest('hex') })
  }
  file('SKILL.md', `---\nname: review\ndescription: ${description}\n---\nUse references/guide.md.\n`)
  file('references/guide.md', '检查清单 · ' + description)
  // The changed bytes have the original size. A length check alone would pass.
  file('references/changed.md', 'original', 'modified')
  return { uri: base + '/SKILL.md', frontmatter, resources }
}

const listed = publish('skill://team/review', 'Team review')
const privateEntry = publish('docs://other/review', 'Other review')

function reply (method, params) {
  switch (method) {
    case 'initialize':
      return {
        protocolVersion: '2025-11-25',
        serverInfo: { name: 'test-skills', version: '1.0.0' },
        capabilities: { resources: {}, extensions: { 'io.modelcontextprotocol/skills': {} } }
      }
    case 'resources/list': return { resources: [] }
    case 'skills/list': return { skills: [listed] }
    case 'skills/get': {
      const skill = [listed, privateEntry].find(entry => entry.uri === params.uri)
      if (skill) return { skill }
      break
    }
    case 'resources/read':
      if (files.has(params.uri)) return { contents: [{ uri: params.uri, text: files.get(params.uri) }] }
      break
  }
}

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line)
  appendFileSync(process.argv[2], JSON.stringify({ method, uri: params?.uri }) + '\n')
  if (id == null) continue
  const result = reply(method, params)
  const response = result ? { result } : { error: { code: -32601, message: 'Unavailable: ' + method } }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...response }) + '\n')
}
