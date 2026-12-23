/**
 * Main-thread handle on the explore tile worker: one promise per tile job, with
 * the returned buffers transferred (no copy), plus the progressive truth hand-off
 * and the live counters the debug HUD reads.
 */

import type { PaletteTables } from '../map/surfaceComposer'
import type {
  ExploreInitMessage, ExploreRectangle, ExplorePlaceProbe, ExplorePlaceProbeJob, ExploreTileMessage, ExploreTileStats,
  ExploreWorkerReply, VegetationScatterJob,
} from './exploreTileProtocol'

export const EMPTY_STATS: ExploreTileStats = {
  terrainTiles: 0, imageryTiles: 0, refinedTiles: 0, refinedFetches: 0, refinedFetchMs: 0,
  imageryMs: 0, terrainMs: 0, truthDecodeMs: 0, exchangeDecodeMs: 0,
  repoAvailable: false, truthReady: false,
}

type TileJob = Omit<ExploreTileMessage, 'type' | 'id'>

/** Bytes before the transferred mesh arrays (see exploreTiles.worker.ts). */
export const MESH_HEADER_BYTES = 80

export interface ExploreTerrainMesh {
  minHeight: number
  maxHeight: number
  boundingSphere: { center: [number, number, number]; radius: number }
  horizonOcclusionPoint: [number, number, number]
  quantizedVertices: Uint16Array
  indices: Uint16Array
  encodedNormals: Uint8Array
  /** Water mask for Cesium's reflective water (ocean and lakes): one byte
   *  per mesh vertex (0 land, 255 water), or a single 0/1 byte for
   *  all-land/all-water tiles. */
  waterMask: Uint8Array
}

export class ExploreTileClient {
  readonly ready: Promise<void>
  stats: ExploreTileStats = { ...EMPTY_STATS }
  onStats: ((stats: ExploreTileStats) => void) | null = null
  onError: ((message: string) => void) | null = null
  /** Truth or a new refinement window landed: cached tiles must be recomposed. */
  onReload: (() => void) | null = null
  private worker: Worker
  private nextId = 1
  private pending = new Map<number, { resolve: (buffer: ArrayBuffer) => void; reject: (error: Error) => void }>()
  private readyResolve: (() => void) | null = null
  private readyReject: ((error: Error) => void) | null = null
  private disposed = false

  private truthSent = false
  private tables?: PaletteTables

  constructor() {
    this.worker = new Worker(new URL('../../workers/exploreTiles.worker.ts', import.meta.url), { type: 'module' })
    this.ready = new Promise<void>((resolve, reject) => {
      this.readyResolve = resolve
      this.readyReject = reject
    })
    this.worker.onmessage = (event: MessageEvent<ExploreWorkerReply>) => {
      const reply = event.data
      if (reply.type === 'result') {
        const entry = this.pending.get(reply.id)
        this.pending.delete(reply.id)
        entry?.resolve(reply.buffer)
        return
      }
      if (reply.type === 'error') {
        const entry = this.pending.get(reply.id)
        this.pending.delete(reply.id)
        entry?.reject(new Error(reply.message))
        return
      }
      if (reply.type === 'fatal') {
        this.readyReject?.(new Error(reply.message))
        this.onError?.(reply.message)
        return
      }
      this.stats = reply.stats
      this.onStats?.(reply.stats)
      if (reply.type === 'ready') this.readyResolve?.()
      if (reply.type === 'truthReady' || reply.type === 'repoWindow') this.onReload?.()
    }
    this.worker.onerror = (event) => {
      const message = event.message || 'explore tile worker failed'
      this.readyReject?.(new Error(message))
      this.onError?.(message)
    }
    // A worker can start decoding truth before the viewer has subscribed.
    // Keep startup failures on the original promise for the viewer to report.
    void this.ready.catch(() => {})
  }

  /** The same worker can already have a height field or a complete mesh
   * when we return to this world. Only pack the cell channels once. */
  initialize(makeInit: () => Omit<ExploreInitMessage, 'type'>): void {
    if (this.tables || this.disposed) return
    const init = makeInit()
    this.tables = init.tables
    this.worker.postMessage({ type: 'init', ...init })
  }

  private request(kind: 'cityHeights' | 'heights' | 'imagery' | 'terrainMesh' | 'vegetation' | 'cover' | 'probe', job: object): Promise<ArrayBuffer> {
    if (this.disposed) return Promise.reject(new Error('explore tile client disposed'))
    const id = this.nextId++
    return new Promise<ArrayBuffer>((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.worker.postMessage({ type: kind, id, ...job })
    })
  }

  async cityHeights({ west, east, north, south }: ExploreRectangle, points: Float64Array): Promise<Float32Array> {
    return new Float32Array(await this.request('cityHeights', { west, east, north, south, points }))
  }

  async heights(job: TileJob): Promise<Float32Array> {
    return new Float32Array(await this.request('heights', job))
  }

  async imagery(job: TileJob): Promise<Uint8Array> {
    return new Uint8Array(await this.request('imagery', job))
  }

  /** Terrain mesh payload for Cesium's QuantizedMeshTerrainData: quantized
   *  vertices, triangle indices and ECEF oct-encoded vertex normals, plus
   *  bounding/horizon volumes. Layout matches the worker's packMesh(). */
  async terrainMesh(job: TileJob): Promise<ExploreTerrainMesh> {
    const buffer = await this.request('terrainMesh', job)
    const view = new DataView(buffer)
    const minHeight = view.getFloat64(0, true)
    const maxHeight = view.getFloat64(8, true)
    const center: [number, number, number] = [view.getFloat64(16, true), view.getFloat64(24, true), view.getFloat64(32, true)]
    const radius = view.getFloat64(40, true)
    const horizon: [number, number, number] = [view.getFloat64(48, true), view.getFloat64(56, true), view.getFloat64(64, true)]
    const vertexCount = view.getUint32(72, true)
    const indexCount = view.getUint32(76, true)
    const qvOffset = MESH_HEADER_BYTES
    const idxOffset = qvOffset + vertexCount * 6
    const nrmOffset = idxOffset + indexCount * 2
    const maskOffset = nrmOffset + vertexCount * 2
    return {
      minHeight,
      maxHeight,
      boundingSphere: { center, radius },
      horizonOcclusionPoint: horizon,
      quantizedVertices: new Uint16Array(buffer, qvOffset, vertexCount * 3),
      indices: new Uint16Array(buffer, idxOffset, indexCount),
      encodedNormals: new Uint8Array(buffer, nrmOffset, vertexCount * 2),
      waterMask: new Uint8Array(buffer, maskOffset),
    }
  }

  /** Refined land/water point probe for the place-info panel. */
  async probe(job: ExplorePlaceProbeJob): Promise<ExplorePlaceProbe> {
    const values = new Float32Array(await this.request('probe', job))
    return {
      heightM: values[0] ?? 0,
      refined: (values[1] ?? 0) > 0.5,
      lake: (values[2] ?? 0) > 0.5,
      seaLevelM: values[3] ?? 0,
    }
  }

  /** Deterministic tree scatter around a point (see protocol layout). */
  async vegetation(job: VegetationScatterJob): Promise<Float32Array> {
    return new Float32Array(await this.request('vegetation', job))
  }

  /** Deterministic ground-cover scatter around a point (same record layout). */
  async cover(job: { lat: number; lon: number; radiusKm?: number }): Promise<Float32Array> {
    return new Float32Array(await this.request('cover', job))
  }

  /** Hand the full-resolution truth over once it downloads; the worker keeps
   *  serving exchange-raster heights until then. */
  sendTruth(blob: Blob, minM: number, maxM: number): void {
    if (this.disposed || this.truthSent) return
    this.truthSent = true
    this.worker.postMessage({ type: 'truth', blob, minM, maxM })
  }

  /** Warm the repository windows covering a jump target while the camera flies. */
  prefetch(lat: number, lon: number, spanKm: number): void {
    if (!this.disposed) this.worker.postMessage({ type: 'prefetch', lat, lon, spanKm })
  }

  setTables(tables: PaletteTables): boolean {
    if (this.disposed || !this.tables || tables === this.tables) return false
    this.tables = tables
    this.worker.postMessage({ type: 'tables', tables })
    return true
  }

  dispose(): void {
    this.disposed = true
    this.worker.terminate()
    for (const entry of this.pending.values()) entry.reject(new Error('explore view closed'))
    this.pending.clear()
  }
}
/** One explore worker per world/planet/tier, kept alive across route mounts so
 *  leaving and returning to the explorer reuses the decoded truth, colour field
 *  and repository windows instead of re-decoding and re-fetching them. */
let shared: { key: string; client: ExploreTileClient } | null = null
let pagehideHooked = false

export function sharedExploreClient(key: string): ExploreTileClient {
  if (shared && shared.key === key) return shared.client
  shared?.client.dispose()
  const client = new ExploreTileClient()
  shared = { key, client }
  if (!pagehideHooked) {
    pagehideHooked = true
    window.addEventListener('pagehide', () => {
      shared?.client.dispose()
      shared = null
    })
  }
  return client
}
