export interface SkillFile {
  relativePath: string
  type: 'markdown' | 'script' | 'config' | 'code' | 'other'
  size: number
}

export interface SkillInfo {
  id: string
  name: string
  description: string
  entryFile?: string
  readOnly?: boolean
  fileCount: number
  files: SkillFile[]
  scripts: Array<{ relativePath: string; language: string }>
  tools: string[]
  createdAt: string
  updatedAt: string
}

export interface SkillImportResult {
  imported: Array<Pick<SkillInfo, 'id' | 'name' | 'description'>>
  errors: Array<{ source: string; message: string }>
}
