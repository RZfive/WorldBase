export interface DatabaseTable {
  name: string
  rowCount: number
  columns: Array<{ name: string; type: string; primaryKey: boolean }>
}

export interface DatabaseInfo {
  projectId: string
  projectName: string
  database: string
  dbPath: string
  fullPath: string | null
  tables: DatabaseTable[]
}

export interface AppDatabaseOverview {
  fullPath: string
  tables: DatabaseTable[]
  lightApps: Array<{ id: string; name: string; createdAt: string; format: string; description?: string }>
}

export interface AppDatabasePage {
  rows: Record<string, unknown>[]
  rowIds: number[]
  total: number
}

export interface AppLightAppBundle {
  state: string
  source: string
  metadata: string
  version: string
  revision: number
}

export interface AppDatabaseAPI {
  overview(): Promise<AppDatabaseOverview | null>
  page(table: string, page: number, pageSize: number): Promise<AppDatabasePage>
  record(table: string, rowId: number): Promise<Record<string, unknown> | null>
  lightApp(id: string): Promise<AppLightAppBundle | null>
}
