/**
 * Chunk streaming scheduler: distance-band LOD selection over the window-local
 * uniform chunk grids (the L1 uniform-per-level convention, not a quadtree),
 * built on the td-core coveringTiles/tileKey primitives so one scheduler family
 * serves both the TD tiles and the voxel chunks.
 *
 * The coarsest LOD always covers the whole window (the background is never
 * evicted); finer LODs stream around the camera footprint. Fetches run with
 * bounded concurrency, meshing happens in a worker, and an LRU caps residency.
 * three.js frustum-culls the resident meshes at render time, so the scheduler
 * only decides what to load, not what to draw.
 */

import { coveringTiles, rect, type Rect } from '../../td-core/tdWindow.ts'
import type { ChunkMesh } from './voxelMesher.ts'
import { chunkKey, type VoxelManifest } from './voxelTypes.ts'

const SIDE = 16
/** Distance bands in chunks of each LOD: LOD0 near, coarser further out. */
const LOD_RADII = [8, 24, 64, Infinity]
/** Camera distance (in window columns) beyond which a LOD is not worth loading:
 * at overview distance the coarsest level alone is the right first picture. */
const LOD_MAX_DISTANCE = [200, 600, 1600, Infinity]
const MAX_RESIDENT = 1500
const FETCH_CONCURRENCY = 6

export interface DesiredChunk {
  key: string
  lod: number
  cx: number
  cz: number
  /** Distance from the camera in window columns (queue priority). */
  dist: number
}

export interface ResidentChunk {
  lod: number
  cx: number
  cz: number
  mesh: ChunkMesh
  lastUsed: number
  /** False while a finer LOD owns this area (or it fell out of the desired set). */
  visible: boolean
}

/**
 * LOD assignment for a camera footprint (window-column units). The coarsest
 * level covers the whole window; finer levels take the chunks within their
 * distance band, finest first.
 */
export function desiredChunks(
  manifest: VoxelManifest,
  camCol: number,
  camRow: number,
  footprint: Rect,
  distanceCols = 0,
): DesiredChunk[] {
  const out: DesiredChunk[] = []
  const assigned = new Set<string>()
  const coarsest = manifest.lodLevels - 1
  for (let lod = 0; lod < manifest.lodLevels; lod++) {
    if (lod !== coarsest && distanceCols > LOD_MAX_DISTANCE[Math.min(lod, LOD_MAX_DISTANCE.length - 1)]) continue
    const stride = 2 ** lod
    const [gz, gx] = manifest.lodGrids[lod]
    const area = lod === coarsest
      ? rect(0, 0, manifest.blocksZ / stride, manifest.blocksX / stride)
      : rect(footprint.top / stride, footprint.left / stride,
        (footprint.bottom - footprint.top) / stride, (footprint.right - footprint.left) / stride)
    const radius = LOD_RADII[Math.min(lod, LOD_RADII.length - 1)]
    for (const tile of coveringTiles(area, SIDE, SIDE)) {
      if (tile.row < 0 || tile.row >= gz || tile.col < 0 || tile.col >= gx) continue
      const key = chunkKey(lod, tile.col, tile.row)
      if (assigned.has(key)) continue
      const centerCol = (tile.col * SIDE + SIDE / 2) * stride
      const centerRow = (tile.row * SIDE + SIDE / 2) * stride
      const dist = Math.hypot(centerCol - camCol, centerRow - camRow)
      // Radii are in chunks of this LOD (16 local columns each).
      if (lod !== coarsest && dist / (SIDE * stride) > radius) continue
      assigned.add(key)
      out.push({ key, lod, cx: tile.col, cz: tile.row, dist })
    }
  }
  return out
}

export interface StreamHooks {
  fetchChunk: (lod: number, cx: number, cz: number, signal: AbortSignal) => Promise<ArrayBuffer>
  /** Worker round-trip: VXC1 bytes → geometry buffers. */
  mesh: (bytes: ArrayBuffer, cx: number, cz: number, lod: number) => Promise<ChunkMesh>
  onAdd: (key: string, entry: ResidentChunk) => void
  onRemove: (key: string) => void
  /** Residents outside the desired set stay cached but hidden: the desired set
   * assigns every area to exactly one LOD, so showing two would z-fight. */
  onVisibility: (key: string, visible: boolean) => void
  /** The fingerprint is no longer cached server-side; re-fetch the manifest. */
  onStale: () => void
}

export class VoxelStream {
  readonly resident = new Map<string, ResidentChunk>()
  private pending = new Map<string, AbortController>()
  private queue: DesiredChunk[] = []
  private queued = new Set<string>()
  private failed = new Set<string>()
  private inFlight = 0
  private desired = new Set<string>()
  private disposed = false
  private tick = 0

  constructor(private manifest: VoxelManifest, private hooks: StreamHooks) {}

  /** Re-evaluate the resident set for a camera position/footprint (throttled by the caller). */
  update(camCol: number, camRow: number, footprint: Rect, distanceCols = 0): void {
    if (this.disposed) return
    this.tick++
    const desired = desiredChunks(this.manifest, camCol, camRow, footprint, distanceCols)
    this.desired = new Set(desired.map((chunk) => chunk.key))
    for (const [key, entry] of this.resident) {
      const visible = this.desired.has(key)
      if (entry.visible !== visible) {
        entry.visible = visible
        this.hooks.onVisibility(key, visible)
      }
    }
    for (const chunk of desired) {
      const entry = this.resident.get(chunk.key)
      if (entry) {
        entry.lastUsed = this.tick
        continue
      }
      if (this.pending.has(chunk.key) || this.queued.has(chunk.key) || this.failed.has(chunk.key)) continue
      this.queue.push(chunk)
      this.queued.add(chunk.key)
    }
    this.queue.sort((a, b) => a.lod - b.lod || a.dist - b.dist)
    this.evict()
    this.pump()
  }

  /** Seed the first picture from an overview bundle (already split into chunks). */
  async seedOverview(chunks: Array<{ bytes: ArrayBuffer; cx: number; cz: number; lod: number }>): Promise<void> {
    for (const chunk of chunks) {
      if (this.disposed) return
      const key = chunkKey(chunk.lod, chunk.cx, chunk.cz)
      if (this.resident.has(key)) continue
      try {
        const mesh = await this.hooks.mesh(chunk.bytes, chunk.cx, chunk.cz, chunk.lod)
        if (this.disposed) return
        this.add(key, { lod: chunk.lod, cx: chunk.cx, cz: chunk.cz, mesh, lastUsed: this.tick, visible: this.desired.has(key) })
      } catch {
        this.failed.add(key)
      }
    }
  }

  /**
   * Quantised ground height under a window position (walk-mode clamp): bilinear
   * over the finest resident chunk's surfY/waterTop, in block units. Null when
   * nothing is resident yet.
   */
  sampleGround(col: number, row: number): { surfY: number; waterTop: number } | null {
    for (let lod = 0; lod < this.manifest.lodLevels; lod++) {
      const stride = 2 ** lod
      const cx = Math.floor(col / (SIDE * stride))
      const cz = Math.floor(row / (SIDE * stride))
      const entry = this.resident.get(chunkKey(lod, cx, cz))
      if (!entry) continue
      const lx = (col - cx * SIDE * stride) / stride - 0.5
      const lz = (row - cz * SIDE * stride) / stride - 0.5
      return {
        surfY: bilinear(entry.mesh.surfY, lx, lz),
        waterTop: bilinear(entry.mesh.waterTop, lx, lz),
      }
    }
    return null
  }

  dispose(): void {
    this.disposed = true
    for (const controller of this.pending.values()) controller.abort()
    this.pending.clear()
    this.queue = []
    this.queued.clear()
    for (const key of [...this.resident.keys()]) {
      this.resident.delete(key)
      this.hooks.onRemove(key)
    }
  }

  private add(key: string, entry: ResidentChunk): void {
    this.resident.set(key, entry)
    this.hooks.onAdd(key, entry)
  }

  private evict(): void {
    if (this.resident.size <= MAX_RESIDENT) return
    const candidates = [...this.resident.entries()]
      .filter(([key]) => !this.desired.has(key))
      .sort((a, b) => a[1].lastUsed - b[1].lastUsed)
    let excess = this.resident.size - MAX_RESIDENT
    for (const [key] of candidates) {
      if (excess <= 0) break
      this.resident.delete(key)
      this.hooks.onRemove(key)
      excess--
    }
  }

  private pump(): void {
    while (this.inFlight < FETCH_CONCURRENCY && this.queue.length) {
      const chunk = this.queue.shift()!
      this.queued.delete(chunk.key)
      if (this.resident.has(chunk.key) || this.pending.has(chunk.key)) continue
      const controller = new AbortController()
      this.pending.set(chunk.key, controller)
      this.inFlight++
      void this.load(chunk, controller)
    }
  }

  private async load(chunk: DesiredChunk, controller: AbortController): Promise<void> {
    try {
      const bytes = await this.hooks.fetchChunk(chunk.lod, chunk.cx, chunk.cz, controller.signal)
      const mesh = await this.hooks.mesh(bytes, chunk.cx, chunk.cz, chunk.lod)
      if (this.disposed) return
      this.add(chunk.key, { lod: chunk.lod, cx: chunk.cx, cz: chunk.cz, mesh, lastUsed: this.tick, visible: this.desired.has(chunk.key) })
    } catch (error) {
      if (this.disposed || controller.signal.aborted) return
      if (error instanceof Error && error.message.includes('409')) this.hooks.onStale()
      else this.failed.add(chunk.key)
    } finally {
      this.pending.delete(chunk.key)
      this.inFlight--
      if (!this.disposed) this.pump()
    }
  }
}

function bilinear(field: Int16Array, lx: number, lz: number): number {
  const x0 = Math.max(0, Math.min(SIDE - 1, Math.floor(lx)))
  const z0 = Math.max(0, Math.min(SIDE - 1, Math.floor(lz)))
  const x1 = Math.min(SIDE - 1, x0 + 1)
  const z1 = Math.min(SIDE - 1, z0 + 1)
  const fx = Math.max(0, Math.min(1, lx - x0))
  const fz = Math.max(0, Math.min(1, lz - z0))
  const top = field[z0 * SIDE + x0] * (1 - fx) + field[z0 * SIDE + x1] * fx
  const bot = field[z1 * SIDE + x0] * (1 - fx) + field[z1 * SIDE + x1] * fx
  return top * (1 - fz) + bot * fz
}
