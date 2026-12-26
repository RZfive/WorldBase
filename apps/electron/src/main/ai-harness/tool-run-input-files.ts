import { displayText } from '../../shared/tool-display-text.js'
import { count, integer, preview, record, text, type Fields, type InputPreview } from './tool-run-fields.js'

// Only workspace and local targets have a known root for click-to-open.
// Never send a shortened, redacted or substituted path to the tab opener.
export function filePathForToolRun (name: string, args: unknown): string {
  if (!/^(?:(?:read|write|edit|patch|delete)_workspace_file|local_(?:read|write)_file)$/.test(name)) return ''
  const a = record(args)
  const path = typeof a?.file_path === 'string' && a.file_path.trim() ? a.file_path.trim()
    : typeof a?.path === 'string' ? a.path.trim() : ''
  if (!path || path.length > 4096 || /[\x00-\x1f]|:\/\/|^data:|\[redacted\]/i.test(path)) return ''
  return displayText(path) === path ? path : ''
}

function patchRange (patch: unknown): string {
  const fields = record(patch)
  const start = integer(fields?.start_line)
  const end = integer(fields?.end_line)
  if (!start || end == null || end < start - 1) return ''
  // An insertion before line N is encoded as [N, N-1].
  return start >= end ? String(start) : start + '–' + end
}

function draftCell (op: unknown): string {
  const fields = record(op)
  const address = text(fields?.address)
  if (!/^[A-Z]{1,3}\d{1,7}$/i.test(address)) return ''
  return [text(fields?.sheet), address].filter(Boolean).join('!')
}

function sample (items: unknown, label: (item: unknown) => string): string {
  if (!Array.isArray(items)) return ''
  const values = items.slice(0, 4).map(label).filter(Boolean)
  return values.join(', ') + (values.length && items.length > 4 ? '…' : '')
}

function documentInput (a: Fields): InputPreview {
  const sheets = Array.isArray(a.sheets) ? a.sheets : []
  const onlySheet = sheets.length === 1 ? record(sheets[0]) : undefined
  return preview([a.file_path || a.path || a.artifact_id], {
    format: a.kind, sheet: a.sheet_name || a.sheetName || onlySheet?.name, range: sample(a.ops, draftCell),
    changes: count(a.ops), slides: count(a.slides), sheets: sheets.length > 1 ? sheets.length : undefined,
    rows: count(a.rows ?? onlySheet?.rows), items: count(a.blocks)
  })
}

export function fileInput (name: string, a: Fields): InputPreview | undefined {
  const project = a.project_id
  const path = a.file_path || a.path
  if (/^(read|write|edit|patch|delete)_(workspace_|project_)?file$|^local_(read|write)_file$/.test(name)) {
    const filePath = filePathForToolRun(name, a)
    const start = integer(a.start_line)
    const patches = name.startsWith('patch_') && Array.isArray(a.patches) ? a.patches : []
    if (!filePath && name.endsWith('_workspace_file')) return {}
    const target = text(filePath || path)
    const label = name.startsWith('read_') && target && start ? target + ':' + start : target
    const suffix = patches.length ? patches.length + ' patches' : name.startsWith('edit_') && a.replace_all === true ? 'replace_all' : ''
    return preview([label, suffix], {
      project, lines: integer(a.max_lines), range: sample(patches, patchRange),
      format: record(a.office_data)?.type
    }, filePath)
  }
  switch (name) {
    case 'list_dir':
    case 'list_project_files':
    case 'list_workspace_files':
      return preview([a.dir_path || a.path || '.'], { project })
    case 'grep':
    case 'grep_search':
    case 'grep_workspace':
    case 'glob':
    case 'glob_search':
    case 'glob_workspace':
      return preview([a.pattern, a.dir_path, a.include_pattern], {
        project, mode: a.output_mode, limit: integer(a.max_results ?? a.limit), pattern: a.is_regexp === true ? 'regex' : undefined
      })
    case 'view_image': {
      const file = text(path)
      const index = integer(a.image_index ?? 0)
      if (file) return preview([file.split(/[\\/]/).pop()], { project, path: file })
      return preview([a.message_id && index != null ? '#' + (index + 1) : a.image_library_id])
    }
    case 'read_document': {
      const chunk = integer(a.chunk_index)
      return preview([a.artifact_id || path], {
        range: sample(a.region_ids, text) || (chunk == null ? '' : '#' + (chunk + 1)), limit: integer(a.max_chars)
      })
    }
    case 'doc_parse':
    case 'doc_write':
    case 'doc_draft':
      return documentInput(a)
    case 'coding_apply':
    case 'coding_verify':
    case 'coding_project':
    case 'coding_edit':
    case 'coding_lsp': {
      const edits = Array.isArray(a.edits) ? a.edits : []
      const files = Array.isArray(a.changed_files) ? a.changed_files : Array.isArray(a.files) ? a.files : []
      const file = path || a.dir_path || files[0] || record(edits[0])?.file_path
      const symbol = a.name || record(a.selector)?.name
      return preview([a.operation, file, symbol, !file && !symbol && project], {
        project, files: files.length || undefined, changes: edits.length || undefined, mode: a.language_id
      })
    }
    case 'coding_diagnose':
    case 'coding_fix_dependencies':
      return preview([project], { items: count(a.issues) ?? count(a.diagnostics), mode: a.dry_run ? 'dry_run' : undefined })
  }
}
