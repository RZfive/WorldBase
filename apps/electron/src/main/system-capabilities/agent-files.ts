import { constants, lstatSync, realpathSync, type Stats } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// Keep the host's built-in Bot readers aligned with the process sandbox.
// Check both requested and canonical paths, including Windows path aliases.
export function protectedAgentPath (candidate: string): boolean {
  const parts = path.resolve(candidate).toLowerCase().split(/[\\/]/).map(name => name.replace(/[ .]+$/u, ''))
  return parts.some((name, index) =>
    ['.ssh', '.aws', '.gnupg', '.azure', '.kube', '.docker', '.codex', '.agents', '.npmrc', '.pypirc', '.netrc',
      '.git-credentials', '.env', 'id_rsa', 'id_ed25519', 'id_ecdsa', 'credentials.json', 'credentials', 'secrets.json'].includes(name) ||
    name.startsWith('.env.') || /\.(?:pem|p12|pfx|key|kdbx)$/u.test(name) ||
    (parts[index - 1] === '.git' && ['config', 'config.worktree', 'hooks', 'credentials'].includes(name)) ||
    (process.platform === 'win32' && index > 0 && name.includes(':')))
}

export function safeAgentRoot (directory: string): boolean {
  if (!path.isAbsolute(directory) || protectedAgentPath(directory)) return false
  const relative = path.relative(directory, realpathSync(os.homedir()))
  return directory !== path.parse(directory).root &&
    (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative))
}

export const readOnlyFlags = constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0)

export function verifyAgentFile (canonical: string, opened: Stats): void {
  const current = lstatSync(canonical)
  if (!opened.isFile() || opened.nlink !== 1 || !current.isFile() ||
      current.dev !== opened.dev || current.ino !== opened.ino ||
      realpathSync(canonical) !== canonical || protectedAgentPath(canonical)) {
    throw new Error('Unsafe file or changed path.')
  }
}
