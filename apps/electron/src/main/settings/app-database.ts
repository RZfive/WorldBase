import { lstat } from 'node:fs/promises'
import path from 'node:path'
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite'
import type { AppDatabaseAPI, DatabaseTable } from '../../shared/database-viewer.js'

// Opt in to Rust's user-facing tables. Indexes, FTS shadow tables and future
// internal tables should never become readable just because they exist.
const appTables = [
  'lightapps', 'lightapp_bundles', 'conversations', 'messages', 'agents', 'memories',
  'schedules', 'usage', 'images', 'image_folders', 'applications', 'application_capabilities',
  'application_grants', 'application_call_audit', 'compaction_checkpoints', 'compaction_metrics', 'settings'
]

function columnsFor (db: DatabaseSync, table: string): DatabaseTable['columns'] {
  // settings.value can include provider credentials. Apply the same projection
  // to schema, previews and individual records before crossing the IPC boundary.
  return db.prepare('SELECT name, type, pk FROM pragma_table_info(?) ORDER BY cid').all(table)
    .filter(column => table !== 'settings' || column.name === 'key')
    .map(column => ({ name: String(column.name), type: String(column.type), primaryKey: Boolean(column.pk) }))
}

function countRows (db: DatabaseSync, table: string) {
  return Number(db.prepare(`SELECT count(*) AS total FROM "${table}"`).get()!.total)
}

// Rust stores 64-bit integers (e.g. checkpoint versions). Preserve their exact
// decimal representation when converting them to numbers would lose precision.
function displayRow (row: Record<string, SQLOutputValue>) {
  for (const [key, value] of Object.entries(row)) {
    if (typeof value === 'bigint') {
      const number = Number(value)
      row[key] = Number.isSafeInteger(number) ? number : value.toString()
    }
  }
  return row
}

function projection (db: DatabaseSync, tables: string[], table: string, preview: boolean) {
  if (!tables.includes(table)) throw new Error('Unknown application table')
  return columnsFor(db, table).map(({ name }) => {
    const field = `"${name.replaceAll('"', '""')}"`
    if (!preview) return field
    // A single page of light app sources or chat attachments can be hundreds
    // of MiB. Only send short excerpts until the user selects a single row.
    return `CASE typeof(${field})
      WHEN 'text' THEN substr(${field}, 1, 256) || CASE WHEN substr(${field}, 257, 1) <> '' THEN '…' ELSE '' END
      WHEN 'blob' THEN substr(${field}, 1, 256)
      ELSE ${field} END AS ${field}`
  }).join(', ')
}

function listLightApps (db: DatabaseSync, tables: string[]) {
  if (!tables.includes('lightapps')) return []
  const hasBundles = tables.includes('lightapp_bundles')
  const rows = db.prepare(`
    SELECT l.id, l.name, l.created_at,
      ${hasBundles ? "CASE WHEN json_valid(b.metadata) THEN json_extract(b.metadata, '$.format') END" : 'NULL'} AS format,
      ${hasBundles ? "CASE WHEN json_valid(b.metadata) THEN substr(json_extract(b.metadata, '$.description'), 1, 240) END" : 'NULL'} AS description
    FROM lightapps l
    ${hasBundles ? 'LEFT JOIN lightapp_bundles b ON b.id = l.id' : ''}
    ORDER BY l.created_at DESC, l.rowid DESC
  `).all()
  return rows.map(row => ({
    id: String(row.id), name: String(row.name), createdAt: String(row.created_at), format: String(row.format ?? 'html'),
    ...(row.description ? { description: String(row.description) } : {})
  }))
}

export function createAppDatabase (dataPath: string): AppDatabaseAPI {
  const fullPath = path.join(dataPath, 'app.sqlite')

  async function read<T> (inspect: (db: DatabaseSync, tables: string[]) => T): Promise<T | null> {
    const file = await lstat(fullPath).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null
      throw error
    })
    if (!file?.isFile()) return null
    const db = new DatabaseSync(fullPath, { readOnly: true })
    try {
      // Keep counts and rows in one snapshot while the Rust harness writes.
      db.exec('BEGIN')
      const existing = db.prepare("SELECT name FROM pragma_table_list WHERE schema = 'main' AND type = 'table'").all()
      const tables = appTables.filter(table => existing.some(row => row.name === table))
      return inspect(db, tables)
    } finally {
      db.close()
    }
  }

  return {
    overview: () => read((db, tables) => ({
      fullPath,
      tables: tables.map(name => ({ name, columns: columnsFor(db, name), rowCount: countRows(db, name) })),
      lightApps: listLightApps(db, tables)
    })),
    async page (table, page, pageSize) {
      if (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(pageSize) ||
          pageSize < 1 || pageSize > 100 || !Number.isSafeInteger((page - 1) * pageSize)) {
        throw new Error('Invalid application table page')
      }
      const result = await read((db, tables) => {
        const columns = projection(db, tables, table, true)
        const query = db.prepare(`SELECT rowid AS _rowId, ${columns} FROM "${table}" ORDER BY rowid DESC LIMIT ? OFFSET ?`)
        query.setReadBigInts(true)
        const entries = query.all(pageSize, (page - 1) * pageSize)
        return {
          total: countRows(db, table),
          rowIds: entries.map(row => Number(row._rowId)),
          rows: entries.map(({ _rowId, ...row }) => displayRow(row))
        }
      })
      if (!result) throw new Error('Application database unavailable')
      return result
    },
    async record (table, rowId) {
      if (!Number.isSafeInteger(rowId)) throw new Error('Invalid application row')
      return read((db, tables) => {
        const columns = projection(db, tables, table, false)
        const query = db.prepare(`SELECT ${columns} FROM "${table}" WHERE rowid = ?`)
        query.setReadBigInts(true)
        const row = query.get(rowId)
        return row ? displayRow(row) : null
      })
    },
    async lightApp (id) {
      if (typeof id !== 'string' || !id) throw new Error('Invalid light app ID')
      return read((db, tables) => {
        if (!tables.includes('lightapp_bundles')) return null
        const row = db.prepare('SELECT state, source, metadata, version, revision FROM lightapp_bundles WHERE id = ?').get(id)
        if (!row) return null
        return {
          state: String(row.state), source: String(row.source), metadata: String(row.metadata),
          version: String(row.version), revision: Number(row.revision)
        }
      })
    }
  }
}
