export type FolderWorkspaceFileKind = 'text' | 'code' | 'markdown' | 'image' | 'svg' | 'binary' | 'large' | 'unknown'

export interface ConversationFolderWorkspaceState {
  rootPath: string
  rootName: string
  /** Preview location only. The primary root remains the conversation binding. */
  activeRootPath?: string
  activeFilePath?: string
  width?: number
}

/** Single-folder calls retain the original IPC shape. */
export type FolderWorkspaceBinding = string | { rootPath: string; additionalRoots: string[] }

export interface FolderWorkspaceFileEntry {
  name: string
  path: string
  type: 'file' | 'directory'
  size?: number
  kind?: FolderWorkspaceFileKind
  language?: string
  children?: FolderWorkspaceFileEntry[]
}

export interface FolderWorkspacePickResult {
  canceled: boolean
  rootPath?: string
  rootName?: string
  /** When multiple selection was requested, includes the primary path first. */
  rootPaths?: string[]
}

export interface FolderWorkspaceListResult {
  rootPath: string
  rootName: string
  entries: FolderWorkspaceFileEntry[]
  totalEntries: number
  truncated: boolean
}

export interface FolderWorkspaceReadResult {
  rootPath: string
  filePath: string
  fileName: string
  size: number
  /** Text content for text-like files; empty for images. */
  content: string
  kind: FolderWorkspaceFileKind
  language?: string
  isMarkdown: boolean
  lineCount: number
  truncated: boolean
  /** Image MIME type when `kind === 'image'` or `kind === 'svg'`. */
  mimeType?: string
  /** Self-contained image source (`data:image/...;base64,...`) for preview. */
  imageDataUrl?: string
}

export interface FolderWorkspaceChangeEvent {
  action: 'created' | 'updated' | 'deleted'
  rootPath: string
  filePath: string
}

/** The code file the user is currently viewing in the folder workspace viewer. */
export interface ActiveCodeViewContext {
  rootPath: string
  rootName: string
  /** Workspace-relative path of the file open in the viewer. */
  filePath: string
  lineCount: number
  truncated: boolean
  /** Line range currently checked/selected in the viewer (1-based, inclusive). */
  selection?: { start: number; end: number }
}
