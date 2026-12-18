/**
 * Main-thread handle on the explore tile worker: one promise per tile job, with
 * the returned buffers transferred (no copy), plus the progressive truth hand-off
 * and the live counters the debug HUD reads.
 */

import type { PaletteTables } from '../map/surfaceComposer'
import type {
  ExploreInitMessage, ExploreTileMessage, ExploreTileStats, ExploreWorkerReply,
} from './exploreTileProtocol'

export const EMPTY_STATS: ExploreTileStats = {
  terrainTiles: 0, imageryTiles: 0, refinedTiles: 0, refinedFetches: 0, refinedFetchMs: 0,
  imageryMs: 0, terrainMs: 0, truthDecodeMs: 0, exchangeDecodeMs: 0,
  repoAvailable: false, truthReady: false,
}

type TileJob = Omit<ExploreTileMessage, 'type' | 'id'>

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

  constructor(init: Omit<ExploreInitMessage, 'type'>) {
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
      if (reply.type === 'truthReady') this.onReload?.()
    }
    this.worker.onerror = (event) => {
      const message = event.message || 'explore tile worker failed'
      this.readyReject?.(new Error(message))
      this.onError?.(message)
    }
    this.worker.postMessage({ type: 'init', ...init })
  }

  private request(kind: 'heights' | 'imagery' | 'vegetation', job: object): Promise<ArrayBuffer> {
    if (this.disposed) return Promise.reject(new Error('explore tile client disposed'))
    const id = this.nextId++
    return new Promise<ArrayBuffer>((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.worker.postMessage({ type: kind, id, ...job })
    })
  }

  async heights(job: TileJob): Promise<Float32Array> {
    return new Float32Array(await this.request('heights', job))
  }

  async imagery(job: TileJob): Promise<Uint8Array> {
    return new Uint8Array(await this.request('imagery', job))
  }

  /** Deterministic tree scatter around a point (see protocol layout). */
  async vegetation(job: { lat: number; lon: number; radiusKm: number; count: number }): Promise<Float32Array> {
    return new Float32Array(await this.request('vegetation', job))
  }

  /** Hand the full-resolution truth over once it downloads; the worker keeps
   *  serving exchange-raster heights until then. */
  sendTruth(blob: Blob): void {
    if (!this.disposed) this.worker.postMessage({ type: 'truth', blob })
  }

  /** Warm the repository windows covering a jump target while the camera flies. */
  prefetch(lat: number, lon: number, spanKm: number): void {
    if (!this.disposed) this.worker.postMessage({ type: 'prefetch', lat, lon, spanKm })
  }

  setTables(tables: PaletteTables): void {
    if (!this.disposed) this.worker.postMessage({ type: 'tables', tables })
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

export function sharedExploreClient(key: string, create: () => ExploreTileClient): ExploreTileClient {
  if (shared && shared.key === key) return shared.client
  shared?.client.dispose()
  const client = create()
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
