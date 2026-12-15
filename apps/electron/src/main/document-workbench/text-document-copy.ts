import fs from 'node:fs/promises'
import path from 'node:path'
import { textDocumentType } from '../../shared/text-document.js'
import { t } from '../i18n/main-i18n.js'
import type { DocumentArtifact } from './document-types.js'

type TextSource = Pick<DocumentArtifact, 'fileName' | 'fileType' | 'filePath'>

export function textDocumentCopyOptions (source: TextSource) {
  const parsed = path.parse(source.fileName.replace(/[\\/:*?"<>|]/g, '-'))
  const extension = parsed.ext.slice(1).toLowerCase()
  if (!extension || textDocumentType(parsed.base) !== source.fileType) {
    throw new Error(t('mainDialog.unsupportedDocumentFormat', { extension }))
  }
  const defaultPath = source.filePath
    ? path.join(path.dirname(source.filePath), `${parsed.name}-copy${parsed.ext}`)
    : parsed.base
  return {
    title: t('mainDialog.textDocSaveCopy'),
    defaultPath,
    filters: [{ name: source.fileType === 'md' ? 'Markdown' : extension.toUpperCase(), extensions: [extension] }]
  }
}

export async function writeTextDocumentCopy (source: TextSource, destination: string, text: string): Promise<string> {
  const [extension] = textDocumentCopyOptions(source).filters[0].extensions
  const output = path.extname(destination).toLowerCase() === `.${extension}` ? destination : `${destination}.${extension}`
  if (source.filePath && path.resolve(output) === path.resolve(source.filePath)) {
    throw new Error(t('mainDialog.textDocExists'))
  }
  try {
    // Exclusive creation also protects the original through aliases and hard links.
    await fs.writeFile(output, text, { encoding: 'utf8', flag: 'wx' })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error(t('mainDialog.textDocExists'))
    throw error
  }
  return output
}
