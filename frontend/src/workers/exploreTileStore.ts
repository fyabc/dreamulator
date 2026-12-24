import { IMAGERY_TILE_PX, MESH_HEADER_BYTES, TERRAIN_TILE_SAMPLES } from '../viewers/explore/exploreTileProtocol'

const LIMIT = { terrainMesh: 2048, imagery: 512 } as const
type Kind = keyof typeof LIMIT
const kinds: Kind[] = ['terrainMesh', 'imagery']

// Bound the payload across all worlds to about 203 MiB. Only production tile
// sizes are admitted. Reject incompatible records before creating typed views.
export function validTile(kind: Kind, buffer: unknown): buffer is ArrayBuffer {
  if (!(buffer instanceof ArrayBuffer)) return false
  if (kind === 'imagery') return buffer.byteLength === IMAGERY_TILE_PX ** 2 * 4
  const n = TERRAIN_TILE_SAMPLES ** 2
  const maskBytes = buffer.byteLength - MESH_HEADER_BYTES - 8 * n
  if (maskBytes !== 1 && maskBytes !== n) return false
  const header = new DataView(buffer)
  for (let offset = 0; offset < 72; offset += 8) {
    if (!Number.isFinite(header.getFloat64(offset, true))) return false
  }
  return header.getUint32(72, true) === n
}

function trim(store: IDBObjectStore, limit: number) {
  const count = store.count()
  count.onsuccess = () => {
    let excess = count.result - limit
    if (excess <= 0) return
    const oldest = store.index('saved').openKeyCursor()
    oldest.onsuccess = () => {
      const cursor = oldest.result
      if (!cursor) return
      store.delete(cursor.primaryKey)
      if (--excess > 0) cursor.continue()
    }
  }
}

/** Best-effort second level. Never await database startup or writes on the
 *  rendering path. Load only keys at startup so misses don't need a round trip. */
export class ExploreTileStore {
  private db?: IDBDatabase
  // The snapshot is a hint for previous sessions. New writes stay in the
  // memory LRU and are discovered on the next page load.
  private readonly keys = { terrainMesh: new Set<IDBValidKey>(), imagery: new Set<IDBValidKey>() }

  constructor() {
    try {
      const open = indexedDB.open('dreamulator-explore-tiles', 1)
      open.onupgradeneeded = () => {
        for (const kind of kinds) open.result.createObjectStore(kind).createIndex('saved', 'saved')
      }
      open.onsuccess = () => {
        const db = open.result
        db.onversionchange = () => { db.close(); this.db = undefined }
        const tx = db.transaction(kinds)
        for (const kind of kinds) {
          const request = tx.objectStore(kind).getAllKeys()
          request.onsuccess = () => { this.keys[kind] = new Set(request.result) }
        }
        tx.oncomplete = () => { this.db = db }
      }
    } catch {
      // Storage may be disabled for this origin.
    }
  }

  read(kind: Kind, key: string): Promise<ArrayBuffer | undefined> | undefined {
    if (!this.db || !this.keys[kind].has(key)) return
    try {
      const request = this.db.transaction(kind).objectStore(kind).get(key)
      return new Promise(resolve => {
        const timer = setTimeout(() => resolve(undefined), 1000)
        request.onerror = () => { clearTimeout(timer); resolve(undefined) }
        request.onsuccess = () => {
          clearTimeout(timer)
          const buffer = request.result?.buffer
          resolve(validTile(kind, buffer) ? buffer : undefined)
        }
      })
    } catch {
      return
    }
  }

  write(kind: Kind, key: string, buffer: ArrayBuffer) {
    if (!this.db || !validTile(kind, buffer)) return
    try {
      const tx = this.db.transaction(kind, 'readwrite')
      const store = tx.objectStore(kind)
      // IndexedDB clones immediately, before postMessage transfers the buffer.
      store.put({ saved: Date.now(), buffer }, key)
      trim(store, LIMIT[kind])
      tx.onabort = () => { this.db?.close(); this.db = undefined }
    } catch {
      // Closed connection or quota failure. The in-memory LRU stays active.
    }
  }
}
