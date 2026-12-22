import type { LightAppSource } from '../../../shared/lightapps'

const FORMAT = 'worldbase.lightapp'
const MAX_SOURCE_BYTES = 2 * 1024 * 1024
// Leave room for the small versioned envelope around a full-size source.
const MAX_FILE_BYTES = MAX_SOURCE_BYTES + 128
const encoder = new TextEncoder()
type SourceAction = NonNullable<LightAppSource['actions']>[number]
export type SharedLightApp = Omit<LightAppSource, 'id'>

function valid (value: unknown): asserts value {
  if (!value) throw new Error('Invalid light app bundle')
}

function record (value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function text (value: unknown) {
  valid(typeof value === 'string' && value.trim())
  return value
}

function strings (value: unknown) {
  valid(Array.isArray(value) && value.length <= 32)
  return value.map(text)
}

function sourceAction (value: unknown): SourceAction {
  valid(record(value))
  const { name, description, inputSchema = { type: 'object', properties: {} }, mutates, code, wasm } = value
  valid(record(inputSchema) && inputSchema.type === 'object')
  valid(mutates === undefined || typeof mutates === 'boolean')
  const action: SourceAction = { name: text(name), description: text(description), inputSchema }
  if (mutates !== undefined) action.mutates = mutates
  if (wasm !== undefined) {
    valid(record(wasm) && !code && !mutates)
    action.wasm = { base64: text(wasm.base64), export: text(wasm.export), args: strings(wasm.args) }
  } else {
    action.code = text(code)
  }
  return action
}

// The same allowlist is used in both directions. In particular, identifiers,
// revisions, enabled flags and saved state cannot travel with the source.
export function lightAppSourceOnly (value: unknown): SharedLightApp {
  valid(record(value))
  const { name, description, html, tsx, permissions, surfaces, actions } = value
  const source: SharedLightApp = { name: text(name) }
  valid(Array.from(source.name).length <= 96)
  if (description !== undefined) {
    valid(typeof description === 'string' && encoder.encode(description).length <= 4096)
    source.description = description
  }
  if (permissions !== undefined) source.permissions = strings(permissions)
  if (surfaces !== undefined) source.surfaces = strings(surfaces)
  if (actions !== undefined) {
    valid(Array.isArray(actions) && actions.length <= 32)
    source.actions = actions.map(sourceAction)
  }
  valid(!(html !== undefined && tsx !== undefined))
  if (html !== undefined) source.html = text(html)
  else if (tsx !== undefined) source.tsx = text(tsx)
  else valid(source.actions?.length)
  valid(encoder.encode(JSON.stringify(source)).length <= MAX_SOURCE_BYTES)
  return source
}

export function makeLightAppBundle (app: LightAppSource) {
  const source = lightAppSourceOnly(app)
  const json = JSON.stringify({ format: FORMAT, version: 1, app: source })
  // Keep a portable file name even for app titles with slashes or control characters.
  const title = source.name.replace(/[^\p{L}\p{N}\p{M} _-]/gu, '').trim() || 'WorldBase'
  const fileName = Array.from(title).slice(0, 56).join('') + '.wbapp.json'
  return { json, fileName }
}

export async function readLightAppBundle (file: File): Promise<SharedLightApp> {
  valid(file.size > 0 && file.size <= MAX_FILE_BYTES && file.name.toLowerCase().endsWith('.json'))
  const data: unknown = JSON.parse(await file.text())
  valid(record(data) && data.format === FORMAT && data.version === 1)
  return lightAppSourceOnly(data.app)
}
