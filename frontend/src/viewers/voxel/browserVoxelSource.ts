/**
 * Browser voxel engine: the static-site / no-tiles fallback path. Samples the
 * selection window from the elevation truth PNG (already in the static export),
 * voxelises it with the shared TS core in the mesher workers, and feeds the same
 * renderer and stream scheduler as the API path — one core, two producers.
 *
 * Declared degradations (v1): the window is capped at recipe.browserVoxel.maxSide
 * columns (effective pitch shown in the UI), hydrology is absent (sea-level water
 * only) and climate is absent (elevation-band biomes): the browser conditioning
 * grid carries surface-basis temperature, not the sea-level channel the voxel
 * core consumes, so feeding it would silently diverge from the API. Both channels
 * join the server multi-end todo and will be reused here once available.
 */

import { recipe } from '../../voxel-core/voxelRecipe.ts'
import { computeWindowScalars } from '../../voxel-core/voxelFields.ts'
import { rintHalfEven } from '../../voxel-core/voxelNoise.ts'
import { recipe as tdRecipe } from '../../td-core/tdRecipe.ts'
import { sampleGlobalElevation, type ElevationRaster } from '../packs/elevationRaster'
import { regionPackWindow, windowSpanY, type RegionWindow } from '../map/regionWindow'
import type { VoxelManifest } from './voxelTypes.ts'
import type { VoxelLocalChunk, VoxelLocalChunkReply, VoxelLocalInit } from '../../workers/voxelChunk.worker.ts'

const SIDE = recipe.format.chunkSide

export interface BrowserVoxelSource {
  manifest: VoxelManifest
  /** Initialise every mesher worker with the held window rasters. */
  attach: (workers: Worker[]) => void
  /** VXC1 bytes of one chunk, computed locally (no HTTP). */
  chunkBytes: (lod: number, cx: number, cz: number) => Promise<ArrayBuffer>
}

/** Stable fingerprint of the sampled window + settings (FNV-1a over strided values). */
function fingerprintOf(raster: ElevationRaster, params: string): string {
  let h = 0x811c9dc5
  const mix = (v: number): void => {
    h ^= v & 0xff
    h = Math.imul(h, 0x01000193)
  }
  for (let i = 0; i < raster.values.length; i += 7) {
    const bits = new Float32Array([raster.values[i]])
    const u = new Uint8Array(bits.buffer)
    for (const b of u) mix(b)
  }
  for (let i = 0; i < params.length; i++) mix(params.charCodeAt(i))
  return (h >>> 0).toString(16).padStart(8, '0') + raster.values.length.toString(16)
}

export interface BrowserSourceInput {
  /** Global truth raster (8K PNG decoded). */
  truth: ElevationRaster
  selection: RegionWindow
  radiusKm: number
  tier: string
  seed: number
  trees: boolean
}

export function createBrowserVoxelSource(input: BrowserSourceInput): BrowserVoxelSource {
  const { truth, selection, radiusKm, tier, seed, trees } = input
  const pitchM = (tdRecipe.coarseKm[tier as '90m' | '30m'] ?? tdRecipe.coarseKm['90m']) / tdRecipe.pixelsPerCell * 1000
  const cap = recipe.browserVoxel.maxSide
  const spanKm = selection.spanKm
  const spanKmY = windowSpanY(selection)
  const snap = (n: number): number => Math.max(SIDE, Math.floor(rintHalfEven(n) / SIDE) * SIDE)
  // Capping coarsens the pitch over the SAME selection extent (the window must
  // not shrink); the y axis then snaps to whole pixels at that pitch, mirroring
  // the server's isotropic-pitch convention.
  const blocksX = snap(Math.min(cap, spanKm * 1000 / pitchM))
  const pitchEff = spanKm * 1000 / blocksX
  const blocksZ = snap(spanKmY * 1000 / pitchEff)
  const effSpanKm = spanKm
  const effSpanKmY = blocksZ * pitchEff / 1000
  const frame = regionPackWindow({ ...selection, spanKm: effSpanKm, spanKmY: effSpanKmY }, radiusKm)
  const raster = sampleGlobalElevation(truth, frame, Math.max(blocksX, blocksZ), false)
  const scalars = computeWindowScalars(raster.values, blocksZ, blocksX, {
    spanKm: effSpanKm, spanKmY: effSpanKmY, temp: null,
  })
  const halo = Math.max(scalars.beachBand + 1, 5) + 1
  const fingerprint = fingerprintOf(raster, `${selection.lat}|${selection.lon}|${effSpanKm}|${effSpanKmY}|${tier}|${seed}|${trees}`)
  const lodGrids: Array<[number, number]> = [0, 1, 2, 3].map((lod) => [
    Math.max(1, Math.floor(blocksZ / (SIDE * 2 ** lod))),
    Math.max(1, Math.floor(blocksX / (SIDE * 2 ** lod))),
  ])
  const manifest: VoxelManifest = {
    schema: 'voxel-manifest-v1',
    fingerprint: `browser-${fingerprint}`,
    vScale: scalars.vScale,
    maxY: scalars.maxY,
    seaLevelY: recipe.seaLevelY,
    minY: recipe.minY,
    effSnowline: scalars.effSnowline,
    coniferY: scalars.coniferY,
    baseLandY: scalars.baseLandY,
    climateSnowline: null,
    beachBand: scalars.beachBand,
    blocksX,
    blocksZ,
    chunksX: blocksX / SIDE,
    chunksZ: blocksZ / SIDE,
    lodLevels: recipe.format.lodLevels,
    lodGrids,
    hScaleM: effSpanKm * 1000 / blocksX,
    climateDriven: false,
    hydrology: false,
    trees,
    tall: false,
    seed,
    window: { lat: selection.lat, lon: selection.lon, spanKm: effSpanKm, spanKmY: effSpanKmY, tier },
  }

  let workers: Worker[] = []
  let nextWorker = 0
  // Id space disjoint from the mesher's request ids so error replies route unambiguously.
  let nextId = 1_000_000_000
  const waiters = new Map<number, (bytes: ArrayBuffer) => void>()
  const onMessage = ({ data }: MessageEvent<VoxelLocalChunkReply>): void => {
    if (data.kind !== 'localChunk') return
    const waiter = waiters.get(data.requestId)
    if (!waiter) return
    waiters.delete(data.requestId)
    waiter(data.bytes)
  }

  return {
    manifest,
    attach(pool) {
      workers = pool
      for (const worker of workers) {
        worker.addEventListener('message', onMessage as EventListener)
        const init: VoxelLocalInit = {
          kind: 'initLocal', requestId: 0,
          // Each worker gets its own copy: a transferred buffer detaches for the rest.
          elev: raster.values.slice(), scalars: scalars as unknown as Record<string, number | null>,
          blocksX, blocksZ, halo, seed, trees, climateDriven: false,
        }
        worker.postMessage(init, { transfer: [init.elev.buffer] })
      }
    },
    chunkBytes(lod, cx, cz) {
      return new Promise((resolve, reject) => {
        if (!workers.length) { reject(new Error('browser voxel workers not attached')); return }
        const worker = workers[nextWorker++ % workers.length]
        const requestId = nextId++
        const timer = setTimeout(() => {
          waiters.delete(requestId)
          reject(new Error('local chunk timeout'))
        }, 30_000)
        waiters.set(requestId, (bytes) => {
          clearTimeout(timer)
          resolve(bytes)
        })
        const request: VoxelLocalChunk = { kind: 'localChunk', requestId, cx, cz, lod }
        worker.postMessage(request)
      })
    },
  }
}
