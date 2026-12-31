import type { ComposerTranslation } from 'vue-i18n'
import type { AuthRequestPayload } from '../../../shared/agent-workspace-types.js'

const REASON_KEY_BY_TEXT: Record<string, string> = {
  '包管理器写操作': 'mainDialog.permissionReasonPackageManagerWrite',
  'Package manager write operation': 'mainDialog.permissionReasonPackageManagerWrite',
  '本次命令将以当前用户身份运行，可访问项目外文件、本机登录环境和网络': 'mainDialog.permissionReasonLocalCommand',
  '本次命令可修改工作区文件': 'mainDialog.permissionReasonWorkspaceCommand',
  'Git 写操作': 'mainDialog.permissionReasonGitWrite',
  'Git write operation': 'mainDialog.permissionReasonGitWrite',
  '可能修改文件系统': 'mainDialog.permissionReasonMayModifyFileSystem',
  'May modify the file system': 'mainDialog.permissionReasonMayModifyFileSystem',
  '递归删除操作': 'mainDialog.permissionReasonRecursiveDelete',
  'Recursive delete operation': 'mainDialog.permissionReasonRecursiveDelete',
  '不安全的权限修改': 'mainDialog.permissionReasonUnsafePermissionChange',
  'Unsafe permission change': 'mainDialog.permissionReasonUnsafePermissionChange',
  '远程代码执行': 'mainDialog.permissionReasonRemoteCodeExecution',
  'Remote code execution': 'mainDialog.permissionReasonRemoteCodeExecution',
  '磁盘操作': 'mainDialog.permissionReasonDiskOperation',
  'Disk operation': 'mainDialog.permissionReasonDiskOperation',
  '规则要求用户确认': 'mainDialog.permissionReasonRuleRequiresConfirmation',
  'Rule requires user confirmation': 'mainDialog.permissionReasonRuleRequiresConfirmation',
  '命令被安全策略禁止': 'mainDialog.permissionReasonCommandDeniedByPolicy',
  'Command blocked by the security policy': 'mainDialog.permissionReasonCommandDeniedByPolicy',
  '该命令需要确认': 'mainDialog.permissionReasonCommandNeedsConfirmation',
  'This command requires confirmation': 'mainDialog.permissionReasonCommandNeedsConfirmation',
  '未识别的命令类型': 'mainDialog.permissionReasonUnrecognizedCommandType',
  'Unrecognized command type': 'mainDialog.permissionReasonUnrecognizedCommandType',
  '该操作会调用外部 MCP 服务': 'mainDialog.permissionReasonExternalMcp',
  'This operation will call an external MCP service': 'mainDialog.permissionReasonExternalMcp',
  '该操作会把 Skill 安装到本地应用，并可在当前会话中立即启用': 'mainDialog.permissionReasonInstallSkill',
  'This operation will install a Skill into the local app and make it available in the current session': 'mainDialog.permissionReasonInstallSkill',
  '该操作会写入 MCP 服务配置，并可能立即连接外部服务': 'mainDialog.permissionReasonInstallMcp',
  'This operation will write MCP service configuration and may connect to an external service immediately': 'mainDialog.permissionReasonInstallMcp',
  '该操作会创建一个会自动运行的 AI 定时任务': 'mainDialog.permissionReasonCreateScheduledTask',
  'This operation will create an AI scheduled task that runs automatically': 'mainDialog.permissionReasonCreateScheduledTask',
  '该操作需要访问本地系统资源': 'mainDialog.permissionReasonLocalResourceAccess',
  'This operation needs access to local system resources': 'mainDialog.permissionReasonLocalResourceAccess'
}

function authorizationTool (title: string): string | undefined {
  return title.match(/^工具 (.+) 需要授权$/)?.[1] || title.match(/^Tool (.+) requires authorization$/)?.[1]
}

// Use the host's operation title or explicit purpose only. A command, filename
// or task description can mention another tool without receiving its scope.
export function approvalScopeHint (
  request: Pick<AuthRequestPayload, 'title' | 'purpose' | 'windowsElevation'>,
  t: ComposerTranslation
): string {
  if (request.windowsElevation || request.purpose === 'team_package') return ''
  if (request.purpose === 'room_workspace') return t('chatUi.authScope.workspace')
  const tool = authorizationTool(request.title)
  switch (tool) {
    case 'run_shell_command':
    case 'run_workspace_command':
    case 'run_project_command':
    case 'local_run_command':
    case 'execute_command':
    case 'start_async_task':
      return t('chatUi.authScope.command')
    case 'coding_verify':
      return t('chatUi.authScope.verify')
    case 'coding_fix_dependencies':
    case 'install_dependencies':
      return t('chatUi.authScope.install')
    case 'create_project':
    case 'finalize_project':
    case 'rebuild_project':
    case 'start_project_server':
    case 'restart_project_server':
    case 'project_dev_start':
    case 'project_dev_restart':
      return t('chatUi.authScope.project')
    case 'run_local_agent':
      return t('chatUi.authScope.externalCli')
    case 'write_active_terminal':
      return t('chatUi.authScope.terminal')
    default:
      return tool === 'mcp_call' || tool?.startsWith('mcp__') ? t('chatUi.authScope.mcp') : ''
  }
}

// The approval response contains only a boolean. Never attribute a denial to
// the user or to a reviewer unless the host provided that specific reason.
export function approvalFailureHint (message: string, t: ComposerTranslation, toolName?: string): string {
  const denied = message.match(/^(?:权限被拒绝：|permission denied: )([a-z][a-z0-9_]+)$/i)
  if (denied && denied[1] === toolName) return t('chatUi.authFailure.unapproved', { tool: toolName })
  switch (message) {
    case 'working directory escapes sandbox':
      return t('chatUi.authFailure.outside')
    case 'a specific non-sensitive workspace is required':
    case 'sandbox root includes the host home or application settings':
    case 'Select a dedicated folder for this task.':
      return t('chatUi.authFailure.protected')
    case 'subprocess isolation unavailable on this device':
    case 'The sandbox launcher is unavailable.':
      return t('chatUi.authFailure.unavailable')
    default:
      return message
  }
}

function isDesktopTool (tool?: string): boolean {
  return tool === 'computer_action' || tool === 'computer_observe'
}

export function translateAuthTitle (title: string, t: ComposerTranslation): string {
  const toolName = authorizationTool(title)
  if (!toolName) return title
  return isDesktopTool(toolName) ? t('chatUi.botActions.' + toolName) : t('mainDialog.permissionToolAuthTitle', { toolName })
}

export function translateAuthDetail (detail: string, t: ComposerTranslation, title = ''): string {
  // The former generic desktop approval stored raw arguments as the detail.
  if (isDesktopTool(authorizationTool(title))) {
    return t('chatUi.computerTools.hiddenArguments')
  }
  return detail.split('\n').map(line => translateAuthDetailLine(line, t)).join('\n')
}

function translateAuthDetailLine (line: string, t: ComposerTranslation): string {
  const reasonKey = REASON_KEY_BY_TEXT[line]
  if (reasonKey) return t(reasonKey)

  const commandMatch = line.match(/^(?:命令|Command):\s*(.*)$/)
  if (commandMatch) return t('mainDialog.permissionDetailCommand', { command: commandMatch[1] })

  const fileMatch = line.match(/^(?:文件|File):\s*(.*)$/)
  if (fileMatch) return t('mainDialog.permissionDetailFile', { filePath: fileMatch[1] })

  const argsMatch = line.match(/^(?:参数|Arguments):\s*(.*)$/)
  if (argsMatch) return t('mainDialog.permissionDetailArgs', { args: argsMatch[1] })

  return line
}
