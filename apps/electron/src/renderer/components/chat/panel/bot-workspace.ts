import { onBeforeUnmount, provide, shallowRef, watch, type InjectionKey } from 'vue'
import { useI18n } from 'vue-i18n'
import type { BotOutputFile, LongTermGoalDefinition, LongTermGoalRun } from '../../../../shared/long-term-goal-types'
import type { LocalFileResult } from '../../../../shared/local-file-link'
import { workspacePathKey } from '../../../../shared/workspace-folders'
import { openWorkspaceFileKey, workspaceFilePath, type FileLinkOptions } from '../../workspace/workspace-file'
import { copyTextToClipboard } from '../export-utils'
import { writtenFileAliases } from '../blocks/file-mentions'
import { botFilePaths } from './bot-file-links'
import { reportContent } from './bot-report'

export interface BotProject {
  id: string
  name: string
  icon?: string
  type?: string
  rootPath?: string
  url?: string
}

export interface BotPreview {
  path: string
  file?: LocalFileResult
  error?: string
  version?: 'snapshot' | 'changed' | 'expired'
  currentPath?: string
}

type OpenBotOutput = (path: string, outputs: BotOutputFile[], menu?: boolean) => Promise<void>
export const openBotOutputKey: InjectionKey<OpenBotOutput> = Symbol('openBotOutput')

// Resolve only within the originating report or turn. A basename may stand
// for a nested output, but never guess between two files with the same name.
export function matchBotOutput (files: BotOutputFile[] | undefined, path: string, root: string) {
  if (!files?.length) return
  const relative = path.replace(/\\/g, '/').replace(/^\.\//, '')
    .replace(/^(?:sandbox:\/(?:mnt\/data\/)?|\/mnt\/data\/)/i, '')
  const key = workspacePathKey(relative)
  const exact = files.find(file => workspacePathKey(file.path) === key ||
    (root && workspacePathKey(workspaceFilePath(file.path, root)) === key))
  if (exact || /^(?:[a-z]:\/|\/|~\/)/i.test(relative)) return exact
  const alias = writtenFileAliases(files.map(file => file.path)).get(relative)
  return alias ? files.find(file => file.path === alias) : undefined
}

// Older reports have no manifest. Label their links as references, since
// they may also include inputs. Never infer outputs from today's file tree.
export function botRunReferences (run: LongTermGoalRun) {
  if (run.outputFiles?.length) return []
  const paths = new Map<string, string>()
  for (const text of [reportContent(run), run.progressSummary, ...(run.evidence || []),
    ...(run.progress || []).filter(item => item.kind === 'file').map(item => item.detail)]) {
    if (!text) continue
    for (const path of botFilePaths(text)) {
      const key = workspacePathKey(path.replace(/\\/g, '/').replace(/^\.\//, ''))
      if (!paths.has(key)) paths.set(key, path)
    }
  }
  return [...paths.values()]
}

async function resolveProject (id: string): Promise<BotProject> {
  const api = window.electronAPI
  const [root, project] = await Promise.all([
    api?.getProjectWorkspaceRoot?.(id).catch(() => null),
    api?.getProject?.(id).catch(() => null)
  ])
  const url = !root?.rootPath && project?.kind === 'web' && typeof project.url === 'string' && /^https?:\/\//i.test(project.url)
    ? URL.parse(project.url)?.href : undefined
  return {
    id, rootPath: root?.rootPath, url,
    name: (typeof project?.name === 'string' && project.name.trim()) || root?.rootName || '',
    icon: typeof project?.icon === 'string' ? project.icon : undefined,
    type: url ? 'web' : typeof project?.type === 'string' ? project.type : 'managed_project'
  }
}

export function useBotWorkspace (
  goal: () => LongTermGoalDefinition | null,
  filesFor: (messageId?: string) => BotOutputFile[] | undefined
) {
  const { t } = useI18n()
  const projects = shallowRef<BotProject[]>([])
  const preview = shallowRef<BotPreview>()
  let pendingProjects: Promise<BotProject[]> = Promise.resolve([])
  let request = 0
  function dismissPreview () {
    request++
    preview.value = undefined
  }

  watch(() => JSON.stringify([goal()?.id, goal()?.targetProjectIds]), () => {
    dismissPreview()
    const ids = [...new Set(goal()?.targetProjectIds || [])]
    projects.value = []
    const pending = pendingProjects = Promise.all(ids.map(resolveProject))
    void pending.then(items => {
      if (pending === pendingProjects) projects.value = items
    })
  }, { immediate: true })
  onBeforeUnmount(dismissPreview)

  async function follow (path: string, options: FileLinkOptions = {}, outputs?: BotOutputFile[]) {
    const bot = goal()
    if (!path.trim()) return
    const api = window.electronAPI
    const token = ++request
    const stale = () => token !== request || bot?.id !== goal()?.id
    if (!options.menu) preview.value = { path }
    try {
      if (!api?.resolveLocalFile) throw new Error(t('chatUi.fileInvalid'))
      const absolute = /^(?:\/|[a-z]:[\\/]|~[\\/]|file:)/i.test(path)
      let rootPath = ''
      if (bot) {
        rootPath = api.getBotWorkspaceRoot
          ? await api.getBotWorkspaceRoot(bot.id).catch(() => '')
          : (await api.getBotWorkspaceInfo?.(bot.id).catch(() => null))?.rootPath || ''
      }
      if (stale()) return
      const output = matchBotOutput(outputs, path, rootPath)
      const additionalRoots = output || options.exact ? [] : [
        ...(bot?.extraWorkspaceFolders || []).map(folder => folder.path),
        ...(await pendingProjects).flatMap(item => item.rootPath ? [item.rootPath] : [])
      ]
      if (stale()) return
      let file: LocalFileResult
      let version: BotPreview['version']
      let currentPath: string | undefined
      // The archived file may still exist after the original has moved, been
      // overwritten or become unreadable. Never fall back to a sibling root.
      const snapshot = async () => output?.snapshotPath
        ? api.resolveLocalFile({ path: output.snapshotPath, exact: true }).catch(() => null) : null
      try {
        if (!rootPath && !absolute) throw new Error(t(bot ? 'chatUi.bot.preferences.workspaceLoadFailed' : 'chatUi.fileInvalid'))
        file = await api.resolveLocalFile({
          path: output?.path || path, rootPath, additionalRoots, exact: !!output || options.exact,
          relativeTo: options.relativeTo, writtenPaths: options.writtenPaths
        })
      } catch (error) {
        const copy = await snapshot()
        if (copy?.kind !== 'file') throw error
        file = copy
        version = 'snapshot'
      }
      if (stale()) return
      if (!version && output && (file.kind !== 'file' || file.size !== output.size || file.mtimeMs !== output.mtimeMs)) {
        const copy = await snapshot()
        if (stale()) return
        if (copy?.kind === 'file') {
          currentPath = file.filePath
          file = copy
          version = 'snapshot'
        } else if (file.kind === 'file') {
          version = output.snapshotPath ? 'expired' : 'changed'
        }
      }
      if (options.menu && api.localFileMenu) {
        const choice = await api.localFileMenu(file, false)
        if (!choice || stale()) return
        if (choice === 'copy') return await copyTextToClipboard(file.filePath)
        if (choice === 'open' || choice === 'reveal') return await api.localFileAction(file.filePath, choice)
      }
      if (file.kind === 'directory') {
        await api.localFileAction(file.filePath, 'reveal')
        if (!stale()) dismissPreview()
        return
      }
      preview.value = { path, file, version, currentPath }
    } catch (cause) {
      if (stale()) return
      const message = cause instanceof Error ? cause.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '') : ''
      preview.value = { path, error: /^(?:EPERM|EACCES)/.test(message) ? t('chatUi.documentAccessDenied')
        : message && !/^(?:Invalid local file path|File is outside the workspace)/.test(message) ? message : t('chatUi.fileInvalid') }
    }
  }

  provide('botFileLinks', true)
  provide(openWorkspaceFileKey, {
    hasProject: () => !!goal(),
    open: follow,
    follow: (path, options) => follow(path, options, options?.relativeTo || options?.exact ? undefined : filesFor(options?.messageId))
  })
  const openOutput: OpenBotOutput = (path, outputs, menu) => follow(path, { menu }, outputs)
  provide(openBotOutputKey, openOutput)
  return { projects, preview, follow, openOutput, dismissPreview }
}
