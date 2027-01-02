import { missingTerrainWater, type TerrainWaterQuery, type TerrainWaterSite } from './terrainWater'
import type { SiteReply, SiteRequest } from './terrainWater.worker'

let worker: Worker | undefined
let queue: Promise<unknown> = Promise.resolve()

export function readTerrainWaterSite(url: string, planet: string, query: TerrainWaterQuery) {
  const request = structuredClone(query)
  const result = queue.then(async (): Promise<TerrainWaterSite> => {
    if (![request.parent, request.revision].every(key => /^[a-f0-9]{64}$/.test(key))) {
      throw new Error('terrain_water_invalid_digest')
    }
    const response = await fetch(url, { cache: 'no-cache' })
    if (missingTerrainWater(response)) return { revision: request.revision, status: 'missing', distance_km: null }
    if (!response.ok) throw new Error(`terrain_water_window_${response.status}`)
    const payload = await response.arrayBuffer()
    const runtime = new URL(`${import.meta.env.BASE_URL}${__PLAYGROUND_RUNTIME_PATH__}`, document.baseURI).href
    const active = worker ??= new Worker(new URL('./terrainWater.worker.ts', import.meta.url), { type: 'module' })
    return new Promise<TerrainWaterSite>((resolve, reject) => {
      active.onmessage = ({ data }: MessageEvent<SiteReply>) => {
        if ('error' in data) reject(new Error(data.error))
        else resolve(data.result)
      }
      active.onerror = error => {
        active.terminate()
        worker = undefined
        reject(new Error(error.message || 'terrain_water_query_failed'))
      }
      active.postMessage({ runtime, payload, planet, query: request } satisfies SiteRequest, [payload])
    })
  })
  queue = result.catch(() => undefined)
  return result
}
