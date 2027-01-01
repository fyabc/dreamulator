import type { Checkpoint } from './buildCheckpoint'

const storeName = 'progress'

// Android may defer localStorage writes past process termination. Keep small, durable
// progress records separate from the large, atomic transaction that saves the world.
export async function checkpointRecord<T = Checkpoint>(world: string,
  update?: (prior?: T) => T | undefined): Promise<T | undefined> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open('dreamulator-build-progress', 1)
    open.onupgradeneeded = () => open.result.createObjectStore(storeName)
    open.onerror = () => reject(open.error)
    open.onsuccess = () => resolve(open.result)
  })
  try {
    return await new Promise<T | undefined>((resolve, reject) => {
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

// These are disposable, uncommitted layers. A progress marker alone can never
// authorize skipping a layer. Keys cannot collide with valid world IDs.
export interface TerrainCheckpoint {
  revision: number
  inputs: string
  producer: string
  files: Map<string, Blob>
  digests: Map<string, string>
}

export function terrainRecord(world: string, update?: (prior?: TerrainCheckpoint) => TerrainCheckpoint | undefined) {
  return checkpointRecord<TerrainCheckpoint>('terrain:' + world, update)
}

export async function discardTerrain(world: string, revision?: number) {
  await terrainRecord(world, prior => revision === undefined || prior?.revision === revision ? undefined : prior)
    .catch(() => { /* An inaccessible checkpoint cannot block a complete build. */ })
}
