export const projectEditors = {
  vscode: 'Visual Studio Code',
  cursor: 'Cursor',
  zed: 'Zed',
  windsurf: 'Windsurf',
  idea: 'IntelliJ IDEA',
  webstorm: 'WebStorm',
  pycharm: 'PyCharm',
  goland: 'GoLand',
  rustrover: 'RustRover'
} as const

export type ProjectOpenTarget = keyof typeof projectEditors | 'terminal' | 'file-manager'
