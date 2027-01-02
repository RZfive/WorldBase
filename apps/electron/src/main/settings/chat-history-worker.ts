import { parentPort, workerData } from 'node:worker_threads'
import { ChatHistoryStorage } from './chat-history-storage.js'
import { cliInbox } from './cli-conversations.js'

const port = parentPort!
const store = new ChatHistoryStorage(workerData.userDataPath)
const inbox = cliInbox(workerData.userDataPath, row => {
  const changed = store.importCli(row)
  if (changed) port.postMessage({ cliConversation: changed })
})
const methods = new Set(['list', 'memoryFolderNames', 'get', 'readWebChat', 'readCompanionBrief', 'storageDetails', 'save', 'appendIfCurrent', 'updateMetadata', 'rename', 'delete'])
port.on('message', ({ id, method, args }) => {
  try {
    if (method === 'close') {
      inbox.close()
      port.postMessage({ id, result: null })
      port.close()
      return
    }
    if (!methods.has(method)) throw new Error('Unknown chat history method')
    if (method === 'list') inbox.drain()
    const result = (store[method as keyof ChatHistoryStorage] as (...args: any[]) => unknown).apply(store, args)
    port.postMessage({ id, result })
  } catch (error) {
    port.postMessage({ id, error: error instanceof Error ? error.message : String(error) })
  }
})
