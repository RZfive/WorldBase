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
      transaction.onabort = () => reject(transaction.error ?? new Error('Resource transaction aborted'))
      try {
        const request = execute(transaction.objectStore('resources'))
        transaction.oncomplete = () => resolve(request.result)
      } catch (error) {
        // A synchronous failure (such as a clone error) must roll back earlier puts too.
        reject(error)
        transaction.abort()
      }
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

/** One transaction for a whole import, even when some clips are large. */
export async function saveCanvasResources (resources: CanvasResource[]): Promise<void> {
  if (!resources.length) return
  await runRequest('readwrite', store => {
    let last = store.put(resources[0])
    for (let i = 1; i < resources.length; i++) last = store.put(resources[i])
    return last
  })
}

export function deleteCanvasResource (id: string): Promise<undefined> {
  return runRequest('readwrite', store => store.delete(id))
}
