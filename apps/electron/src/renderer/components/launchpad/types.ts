import type { LightAppSummary } from '../../../shared/lightapps'

export interface ProjectRuntime {
  status?: string
  port?: number
}

export interface Project {
  id: string
  name?: string
  type?: string
  icon?: string
  kind?: 'project' | 'web'
  url?: string
  description?: string
  framework?: string
  lightApp?: LightAppSummary
  createdAt?: string
  updatedAt?: string
  runtime?: ProjectRuntime
  aiReady?: boolean
  aiUpgradeAvailable?: boolean
  [key: string]: unknown
}

export interface LaunchFolder {
  id: string
  name: string
  projectIds: string[]
}

export interface LaunchpadDragItem {
  id: string
  type: 'project' | 'folder'
  source: 'top-level' | 'folder'
  folderId?: string | null
}

export type LaunchpadDropAction = 'before' | 'after' | 'merge' | 'into-folder' | 'append'

export interface LaunchpadDropTarget {
  id: string
  type: 'project' | 'folder' | 'grid'
  action: LaunchpadDropAction
  folderId?: string | null
}

export type LaunchpadGridItem =
  | { kind: 'folder'; data: LaunchFolder }
  | { kind: 'project'; data: Project }
