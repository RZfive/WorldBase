import { app } from 'electron'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'

// First launch starts reporting and rollout selection concurrently. Both must
// use the same ID, including before install-id.json is first written.
let pending: Promise<string> | undefined

async function readOrCreate (): Promise<string> {
  const file = path.join(app.getPath('userData'), 'install-id.json')
  try {
    const parsed = JSON.parse(await fs.readFile(file, 'utf8')) as { id?: unknown }
    if (typeof parsed?.id === 'string' && parsed.id.trim()) return parsed.id.trim()
  } catch (error) {
    // Never replace an existing ID after a transient read or permission error.
    if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const id = randomUUID()
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, JSON.stringify({ id }, null, 2), 'utf8')
  return id
}

export function getOrCreateInstallId (): Promise<string> {
  pending ??= readOrCreate().finally(() => { pending = undefined })
  return pending
}
