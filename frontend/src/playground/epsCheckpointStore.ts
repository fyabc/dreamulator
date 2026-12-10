import type { StockMapCheckpoint } from '../eps/stockMapCheckpoint'

const storeName = 'checkpoints'

/** Use one transaction per read or replacement so a failed write keeps the previous checkpoint. */
async function checkpointRequest<Result>(mode: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest<Result>) {
  const database = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('dreamulator-eps-checkpoints', 1)
    request.onupgradeneeded = () => request.result.createObjectStore(storeName)
    request.onerror = () => reject(request.error)
    request.onsuccess = () => resolve(request.result)
  })
  try {
    return await new Promise<Result>((resolve, reject) => {
      const transaction = database.transaction(storeName, mode)
      const request = action(transaction.objectStore(storeName))
      transaction.oncomplete = () => resolve(request.result)
      transaction.onabort = () => reject(request.error ?? transaction.error)
    })
  } finally {
    database.close()
  }
}

export async function loadEpsCheckpoint(scope: string): Promise<StockMapCheckpoint | null> {
  return await checkpointRequest('readonly', store => store.get(scope)) ?? null
}

export async function saveEpsCheckpoint(scope: string, checkpoint: StockMapCheckpoint) {
  await checkpointRequest('readwrite', store => store.put(checkpoint, scope))
}
