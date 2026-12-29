import { sha256 } from './creationSnapshot'
import { windowBounds, type WindowEntry } from './windowIndex'
import { WINDOW_INDEX_SCHEMA, type TerrainWaterIndex } from '../api/terrainWater'

type Scope = { planet: string; parent: string; grid_id: string; radius: number }
type Records = Record<string, Omit<WindowEntry, 'digest'>>
const digest = /^[a-f0-9]{64}$/

// A cached record can locate a candidate, but never replaces validation on selection.
export function candidate(records: Records, hash: string, radius: number): WindowEntry | undefined {
  const item = records[hash]
  if (!item || !Number.isSafeInteger(item.bytes) || item.bytes <= 0 || item.bytes > 64 * 2 ** 20 ||
    !Array.isArray(item.tiles) || !item.tiles.length || !item.tiles.every(key => typeof key === 'string' &&
    /^\d+\/\d+\/\d+$/.test(key)) || !['truth', '720m', '90m', '30m'].includes(item.tier) ||
    typeof item.requested_tier !== 'string' || (item.tier === 'truth' ? item.pair !== undefined :
      typeof item.pair !== 'string' || !digest.test(item.pair)) ||
    (item.water_mode !== undefined || item.strict_verified !== undefined) &&
      ((item.water_mode !== 'display' && item.water_mode !== 'simple') || item.strict_verified !== false)) return
  try { windowBounds(item.view, radius) } catch { return }
  return { ...item, digest: hash }
}

export async function diskRecords(file: Blob | undefined, scope: Scope): Promise<Records> {
  if (!file || file.size > 64 * 2 ** 20) return {}
  try {
    const { payload, sha256: checksum } = JSON.parse(await file.text())
    if (typeof payload !== 'string' || await sha256(new Blob([payload])) !== checksum) return {}
    const data: TerrainWaterIndex = JSON.parse(payload)
    if (data.schema === WINDOW_INDEX_SCHEMA && data.planet === scope.planet &&
      data.parent === scope.parent && data.grid_id === scope.grid_id &&
      data.windows && !Array.isArray(data.windows) && typeof data.windows === 'object') {
      return data.windows as Records
    }
  } catch { /* Missing or damaged optional index. Read the original windows. */ }
  return {}
}

// Only store metadata for content hashes actually enumerated in the selected directory.
// No authorization handles, absolute paths, or snapshot bodies are retained.
export async function localRecords(scope: Scope, base: string, save?: Records): Promise<Records> {
  if (typeof indexedDB === 'undefined') return {}
  const key = [WINDOW_INDEX_SCHEMA, base, scope.planet, scope.parent, scope.grid_id]
  try {
    return await new Promise<Records>((resolve) => {
      const request = indexedDB.open('dreamulator-window-catalog', 1)
      request.onupgradeneeded = () => request.result.createObjectStore('records')
      request.onerror = request.onblocked = () => resolve({})
      request.onsuccess = () => {
        const db = request.result
        try {
          const tx = db.transaction('records', save ? 'readwrite' : 'readonly')
          const store = tx.objectStore('records')
          const read = save ? undefined : store.get(key)
          if (save) store.put(save, key)
          tx.oncomplete = () => resolve(read?.result ?? {})
          tx.onabort = () => resolve({})
        } catch { resolve({}) } finally { db.close() }
      }
    })
  } catch { return {} }
}
