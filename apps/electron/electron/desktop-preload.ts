import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import type { DesktopPanelAPI, DesktopSnapshot } from '../src/shared/desktop-notifications.js'

// A distinct sandboxed entry. No forwarding of arbitrary channels or Electron events.
contextBridge.exposeInMainWorld('desktopPanel', {
  getState: () => ipcRenderer.invoke('desktop:state'),
  configure: patch => ipcRenderer.invoke('desktop:configure', patch),
  onChange (callback) {
    const listener = (_: IpcRendererEvent, state: DesktopSnapshot) => callback(state)
    ipcRenderer.on('desktop:change', listener)
    return () => { ipcRenderer.removeListener('desktop:change', listener) }
  },
  onVisible (callback) {
    const listener = (_: IpcRendererEvent, visible: boolean, mode: 'tasks' | 'chat') => callback(visible, mode)
    ipcRenderer.on('desktop:visible', listener)
    return () => { ipcRenderer.removeListener('desktop:visible', listener) }
  },
  hide: () => ipcRenderer.send('desktop:hide'),
  resize: (height, composer) => ipcRenderer.send('desktop:resize', height, composer),
  open: target => ipcRenderer.send('desktop:open', target),
  send: (text, id) => ipcRenderer.invoke('desktop:send', text, id),
  retrySave: (id, turnId) => ipcRenderer.invoke('desktop:retrySave', id, turnId),
  read: (id, turnId) => ipcRenderer.send('desktop:read', id, turnId)
} satisfies DesktopPanelAPI)
