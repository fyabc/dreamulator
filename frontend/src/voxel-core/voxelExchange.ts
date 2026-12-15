/**
 * Node-bridge entry for the shared voxel core (mirrors td-core/tdExchange.ts).
 *
 * Python (`map/voxel_core.py` via `node_voxel.mjs`) calls these for parity: scalar
 * reference formulas evaluated on points, and VXC1 cross-decode (Python-written
 * bytes → JSON fields). The browser imports the core modules directly. The full
 * window encode (file-path based) is added with the Python producer.
 */

import { hashDraw, fbmValueNoise2D, rintHalfEven } from './voxelNoise.ts'
import { climateBiomeIds } from './voxelClimate.ts'
import { computeWindowScalars, chunkFields } from './voxelFields.ts'
import { decodeChunk, decodeOverview } from './voxelFormat.ts'
import { oreHash } from './voxelColumns.ts'

/** Evaluate a scalar reference formula on a list of parameter objects (parity). */
export function referenceEvaluate(op: string, points: Record<string, number>[]): unknown[] {
  return points.map((p) => {
    switch (op) {
      case 'hashDraw':
        return hashDraw(p.seed, p.salt, p.x, p.z, p.i)
      case 'rintHalfEven':
        return rintHalfEven(p.x)
      case 'oreHash':
        return oreHash(p.gx, p.y, p.gz, p.seed)
      case 'fbm': {
        const out = fbmValueNoise2D(p.height, p.width, p.seed, p.originX ?? 0, p.originZ ?? 0)
        return Array.from(out)
      }
      case 'climateBiomeIds': {
        const n = p.n
        const t = Array.from({ length: n }, (_, i) => p[`t${i}`])
        const pr = Array.from({ length: n }, (_, i) => p[`p${i}`])
        const e = Array.from({ length: n }, (_, i) => p[`e${i}`])
        const sl = Array.from({ length: n }, (_, i) => p[`sl${i}`])
        const base = Array.from({ length: n }, (_, i) => p[`b${i}`])
        return Array.from(climateBiomeIds(t, pr, e, sl, base))
      }
      case 'windowScalars': {
        const n = p.n
        const elev = Array.from({ length: n }, (_, i) => p[`e${i}`])
        return computeWindowScalars(elev, p.blocksZ, p.blocksX, {
          spanKm: p.spanKm, vScale: p.vScale, maxExaggeration: p.maxExaggeration,
          tall: !!p.tall, realScale: !!p.realScale,
        })
      }
      default:
        throw new Error(`Unknown voxel reference op: ${op}`)
    }
  })
}

/** Decode VXC1 bytes (base64) to JSON fields — pins the format dual. */
export function decodeChunkBase64(b64: string): unknown {
  const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))
  const d = decodeChunk(bytes)
  return {
    cx: d.cx, cz: d.cz, lod: d.lod, flags: d.flags,
    surfY: Array.from(d.surfY), waterTop: Array.from(d.waterTop),
    surfBlock: Array.from(d.surfBlock), biome4: Array.from(d.biome4),
    border: Array.from(d.border), borderWater: Array.from(d.borderWater),
    overlays: d.overlays,
  }
}

/** Decode an overview bundle (base64) to its chunks' coordinates — pins the layout. */
export function decodeOverviewBase64(b64: string): unknown {
  const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))
  const chunks = decodeOverview(bytes)
  return {
    count: chunks.length,
    chunks: chunks.map((c) => {
      const d = decodeChunk(c)
      return { cx: d.cx, cz: d.cz, lod: d.lod, flags: d.flags, overlays: d.overlays.length }
    }),
  }
}

/** Compute chunk fields from an inline halo patch (parity with numpy chunk_fields). */
export function chunkFieldsRef(params: {
  elevPatch: number[]
  scalars: Record<string, number | null>
  cx: number
  cz: number
  seed: number
  halo: number
  riverOnset: number
  trees?: boolean
  tempPatch?: number[] | null
  precipPatch?: number[] | null
}): unknown {
  const f = chunkFields({
    elevPatch: params.elevPatch,
    scalars: params.scalars as never,
    cx: params.cx, cz: params.cz, seed: params.seed, halo: params.halo,
    riverOnset: params.riverOnset, trees: params.trees,
    tempPatch: params.tempPatch ?? null, precipPatch: params.precipPatch ?? null,
  })
  return {
    surfY: Array.from(f.surfY), surfBlock: Array.from(f.surfBlock),
    waterTop: Array.from(f.waterTop), biome4: Array.from(f.biome4),
    border: Array.from(f.border), borderWater: Array.from(f.borderWater),
    overlays: f.overlays,
  }
}