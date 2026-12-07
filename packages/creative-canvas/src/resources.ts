export interface CanvasResource {
  id: string
  title: string
  mime: string
  blob: Blob
}

function openDatabase (): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('worldbase-creative-canvas', 1)
    request.onupgradeneeded = () => request.result.createObjectStore('resources', { keyPath: 'id' })
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

async function runRequest<Result> (
  mode: IDBTransactionMode,
  execute: (store: IDBObjectStore) => IDBRequest<Result>
): Promise<Result> {
  const database = await openDatabase()
  try {
    return await new Promise<Result>((resolve, reject) => {
      const transaction = database.transaction('resources', mode)
      const request = execute(transaction.objectStore('resources'))
      transaction.oncomplete = () => resolve(request.result)
      transaction.onabort = () => reject(transaction.error)
      transaction.onerror = () => reject(transaction.error)
    })
  } finally {
    database.close()
  }
}

export function listCanvasResources (): Promise<CanvasResource[]> {
  return runRequest('readonly', store => store.getAll())
}

export function saveCanvasResource (resource: CanvasResource): Promise<IDBValidKey> {
  return runRequest('readwrite', store => store.put(resource))
}

export function deleteCanvasResource (id: string): Promise<undefined> {
  return runRequest('readwrite', store => store.delete(id))
}
