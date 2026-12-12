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

/** Remove only the checkpoint for the selected world, branch and body. */
export async function deleteEpsCheckpoint(scope: string) {
  await checkpointRequest('readwrite', store => store.delete(scope))
}

export async function saveEpsCheckpoint(scope: string, checkpoint: StockMapCheckpoint) {
  let saved = checkpoint
  await checkpointRequest('readwrite', store => {
    const read = store.get(scope)
    read.onsuccess = () => {
      const previous: StockMapCheckpoint | undefined = read.result
      if (previous?.runId === checkpoint.runId && previous.step > checkpoint.step) saved = previous
      else store.put(checkpoint, scope)
    }
    return read
  })
  return saved
}
