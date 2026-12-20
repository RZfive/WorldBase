import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { baseParse } from '@vue/compiler-dom'
import { parse } from 'vue/compiler-sfc'

const canvasUiDirectory = new URL('../../../packages/creative-canvas/src/ui/', import.meta.url)
const hostUiUrl = new URL('../../../packages/creative-canvas/src/host-ui.ts', import.meta.url)
const hostRegistrationUrl = new URL('../src/renderer/plugins/creative-canvas-host.ts', import.meta.url)
const wrapperForTag = {
  button: 'UiButton',
  input: 'UiInput',
  textarea: 'UiTextarea',
  select: 'UiNativeSelect',
  dialog: 'UiDialogSurface',
  details: 'UiCollapsible',
  summary: 'UiCollapsibleTrigger',
}
const voidTags = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr'])

async function listVueFiles (directory, prefix = '') {
  const entries = await readdir(new URL(prefix, directory), { withFileTypes: true })
  const files = []
  for (const entry of entries) {
    const relative = join(prefix, entry.name)
    if (entry.isDirectory()) files.push(...await listVueFiles(directory, relative))
    else if (entry.isFile() && entry.name.endsWith('.vue')) files.push(relative)
  }
  return files
}

function findUnwrappedControls (nodes, ancestors, file, failures) {
  for (const node of nodes) {
    if (node.type !== 1) continue
    const tag = node.tag.toLowerCase()
    let requiredWrapper = wrapperForTag[tag]
    if (tag === 'input') {
      const type = node.props.find(prop => prop.type === 6 && prop.name === 'type')?.value?.content
      if (type === 'radio') requiredWrapper = 'UiRadio'
    }
    if (requiredWrapper && !ancestors.includes(requiredWrapper)) {
      failures.push(`${file}:${node.loc.start.line} <${tag}> needs ${requiredWrapper}`)
    }
    findUnwrappedControls(node.children, [...ancestors, node.tag], file, failures)
  }
}

test('canvas controls use the shared host UI components', async () => {
  const failures = []
  for (const relative of await listVueFiles(canvasUiDirectory)) {
    const url = new URL(relative, canvasUiDirectory)
    const { descriptor, errors } = parse(await readFile(url, 'utf8'), { filename: url.pathname })
    assert.deepEqual(errors, [], `${relative} has invalid Vue syntax`)
    if (!descriptor.template) continue
    const ast = baseParse(descriptor.template.content, { isVoidTag: tag => voidTags.has(tag) })
    findUnwrappedControls(ast.children, [], relative, failures)
  }
  assert.deepEqual(failures, [])
})

test('canvas host exposes the shared controls used by canvas views', async () => {
  const [contract, registration] = await Promise.all([
    readFile(hostUiUrl, 'utf8'),
    readFile(hostRegistrationUrl, 'utf8'),
  ])
  for (const name of ['ChatInput', 'UiButton', 'UiCollapsible', 'UiCollapsibleContent', 'UiCollapsibleTrigger', 'UiDialogFrame', 'UiDialogSurface', 'UiInput', 'UiNativeSelect', 'UiRadio', 'UiTextarea']) {
    assert.match(contract, new RegExp(`\\b${name}\\b`), `${name} is absent from CanvasHost`)
    assert.match(registration, new RegExp(`\\b${name}\\b`), `${name} is absent from the Electron host`)
  }
})
