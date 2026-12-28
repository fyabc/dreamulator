import type { Checkpoint } from './buildCheckpoint'

const storeName = 'progress'

// Android may defer localStorage writes past process termination. Keep small, durable
// progress records separate from the large, atomic transaction that saves the world.
export async function checkpointRecord(world: string,
  update?: (prior?: Checkpoint) => Checkpoint | undefined): Promise<Checkpoint | undefined> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open('dreamulator-build-progress', 1)
    open.onupgradeneeded = () => open.result.createObjectStore(storeName)
    open.onerror = () => reject(open.error)
    open.onsuccess = () => resolve(open.result)
  })
  try {
    return await new Promise<Checkpoint | undefined>((resolve, reject) => {
      const tx = update ? db.transaction(storeName, 'readwrite', { durability: 'strict' })
        : db.transaction(storeName, 'readonly')
      const store = tx.objectStore(storeName)
      const read = store.get(world)
      if (update) read.onsuccess = () => {
        const next = update(read.result)
        if (next === read.result) return
        if (next) store.put(next, world)
        else store.delete(world)
      }
      tx.oncomplete = () => resolve(read.result)
      tx.onabort = () => reject(tx.error)
    })
  } finally { db.close() }
}
