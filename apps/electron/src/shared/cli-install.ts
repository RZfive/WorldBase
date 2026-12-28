export interface CliInstallStatus {
  /** Includes a command installed outside of the app. */
  installed: boolean
  /** The app has verified ownership and can safely uninstall this copy. */
  managed: boolean
  /** A CLI executable is available in the running desktop build. */
  available: boolean
  /** The command is on PATH, or configured for new terminals. */
  pathReady: boolean
  /** Absolute path of the app's install target. */
  path: string
  /** A different command on PATH or an unmanaged file at the target. */
  conflict?: string
  error?: string
}
