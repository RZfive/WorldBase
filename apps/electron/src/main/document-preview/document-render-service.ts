import fs from 'node:fs/promises'
import type {
  DocumentFileType,
  DocumentRenderAsset,
  DocumentRenderPreview
} from '../document-workbench/document-types.js'
import { getImageMimeType } from '../../shared/image-file-types.js'
import { TEXT_DOCUMENT_MIME } from '../../shared/text-document.js'
import { t } from '../i18n/main-i18n.js'
import { buildWordHtmlPreview } from './word-html-preview.js'
import { readWorkbook } from '../document-workbench/workbook-client.js'
import { buildPptxHtmlPreview } from './pptx-html-preview.js'

export async function buildDocumentRenderPreview (filePath: string, fileType: DocumentFileType): Promise<DocumentRenderPreview> {
  const generatedAt = new Date().toISOString()

  if (fileType === 'image') {
    return {
      kind: 'image',
      source: 'original',
      status: 'ready',
      mimeType: getImageMimeType(filePath) || 'application/octet-stream',
      assetPath: filePath,
      generatedAt
    }
  }

  if (fileType === 'pdf') {
    return {
      kind: 'pdf',
      source: 'original',
      status: 'ready',
      mimeType: 'application/pdf',
      assetPath: filePath,
      generatedAt
    }
  }

  if (fileType === 'md' || fileType === 'txt' || fileType === 'csv' || fileType === 'tsv') {
    // Text formats share the same editor and load the exact original bytes.
    // Only Markdown goes through the rich Markdown and Mermaid pipeline.
    return {
      kind: 'markdown',
      source: 'original',
      status: 'ready',
      mimeType: `${TEXT_DOCUMENT_MIME[fileType]}; charset=utf-8`,
      assetPath: filePath,
      generatedAt
    }
  }

  if (fileType === 'docx') {
    try {
      const assetPath = await buildWordHtmlPreview(filePath)
      return {
        kind: 'html',
        source: 'generated',
        status: 'ready',
        mimeType: 'text/html; charset=utf-8',
        assetPath,
        generatedAt
      }
    } catch (error) {
      return {
        kind: 'structured',
        source: 'fallback',
        status: 'unavailable',
        error: t('mainDialog.wordPreviewFallbackError', { message: (error as Error).message || String(error) }),
        generatedAt
      }
    }
  }

  if (fileType === 'xlsx') {
    try {
      return (await readWorkbook(filePath)).render!
    } catch (error) {
      return {
        kind: 'structured',
        source: 'fallback',
        status: 'unavailable',
        error: t('mainDialog.excelPreviewFallbackError', { message: (error as Error).message || String(error) }),
        generatedAt
      }
    }
  }

  if (fileType === 'pptx') {
    try {
      const assetPath = await buildPptxHtmlPreview(filePath)
      return {
        kind: 'html',
        source: 'generated',
        status: 'ready',
        mimeType: 'text/html; charset=utf-8',
        assetPath,
        generatedAt
      }
    } catch (error) {
      return {
        kind: 'structured',
        source: 'fallback',
        status: 'unavailable',
        error: t('mainDialog.pptxPreviewFallbackError', { message: (error as Error).message || String(error) }),
        generatedAt
      }
    }
  }

  return {
    kind: 'structured',
    source: 'fallback',
    status: 'unavailable',
    error: t('mainDialog.unsupportedRealPreviewFormat', { fileType }),
    generatedAt
  }
}

export async function readDocumentRenderAsset (render: DocumentRenderPreview | undefined): Promise<DocumentRenderAsset | null> {
  if (!render || render.status !== 'ready' || render.kind === 'structured' || render.kind === 'workbook' || !render.mimeType) {
    return null
  }

  if (render.inlineContent !== undefined) {
    return {
      mimeType: render.mimeType,
      bytes: new Uint8Array(Buffer.from(render.inlineContent, 'utf8'))
    }
  }

  if (!render.assetPath) return null

  const bytes = await fs.readFile(render.assetPath)
  return {
    mimeType: render.mimeType,
    bytes: new Uint8Array(bytes)
  }
}
