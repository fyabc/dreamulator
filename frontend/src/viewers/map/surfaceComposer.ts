/**
 * Client-side satellite surface composer: the per-pixel reflectance formula of
 * the server display raster's satellite style, as a pure function over raster
 * arrays.  The server reference is `dreamulator.map.display_raster.
 * satellite_surface_colour`; parity is pinned by
 * `tests/test_map/test_surface_composer_parity.py` through the Node bridge.
 *
 * Inputs are per-pixel arrays rasterized from the exchange heightmap and mesh (
 * land/lake masks, ice thickness, biome reflectance) plus the truth elevation.
 * Hillshade is intentionally not part of this core: the viewer applies relief
 * separately, matching the server block renderer's ordering.
 */

import { aboveSea, coastalSource, extendLakes, rasterHeightAboveSea, type ClimateRasterTerrain } from './rasterDomain.ts'
import { biomeTint, landTint, softenLand } from '../celestial/land.ts'
import { interpolate, readElevationPng } from '../packs/elevationRaster.ts'

/** Palette tables read from palettes.json by the caller (app via the vite alias,
 *  server parity bridge via the Python adapter) — the core stays DOM-free so
 *  Node can load it directly. */
export interface PaletteTables {
  reflectance: Record<string, [number, number, number]>
  whittaker: Record<string, string>
}

interface SurfaceRaster {
  width: number
  height: number
  /** Truth elevation per pixel, metres. */
  finalM: Float32Array
  /** Elevation used for coastlines and depth, in metres. */
  baseM: Float32Array
  /** 1 where the pixel's cell is land-class (land_fraction > 0.5). */
  landMask: Uint8Array
  /** 1 where the pixel's cell carries a lake (lake_fraction > 0.5). */
  lake: Uint8Array
  /** Per-pixel biome reflectance RGB in 0..1, or null without climate. */
  biomeRgb: Float32Array | null
  seaLevelM: number
  iceBlend: number
}

export interface SurfaceComposerInput extends SurfaceRaster {
  /** Ice thickness per pixel, metres. */
  iceM: Float32Array
}

const clamp01 = (u: number): number => (u < 0 ? 0 : u > 1 ? 1 : u)
const smoothstep = (u: number): number => {
  const v = clamp01(u)
  return v * v * (3 - 2 * v)
}

export const iceCoverage = (metres: number) => smoothstep(metres / 50)

const DEEP = [0.035, 0.095, 0.21]
const MID = [0.06, 0.17, 0.34]
const SHELF = [0.14, 0.39, 0.48]

/** Ocean depth ramp (deep navy → mid blue → coastal shelf). Single source shared
 *  with the local-3D refined-water colour so refined and unrefined seas match. */
export function oceanReflectance(depthM: number): [number, number, number] {
  const shallow = smoothstep(1 - depthM / 250)
  const mid = smoothstep(1 - depthM / 2500)
  const out: [number, number, number] = [0, 0, 0]
  for (let c = 0; c < 3; c++) {
    const base = DEEP[c] + (MID[c] - DEEP[c]) * mid
    out[c] = base + (SHELF[c] - base) * shallow
  }
  return out
}
const BARE_LOW = [0.42, 0.38, 0.30]
const BARE_HIGH = [0.52, 0.48, 0.42]
const ROCK = [0.46, 0.43, 0.39]
const SNOW = [0.89, 0.92, 0.95]
const LAKE = [28 / 255, 68 / 255, 108 / 255]
const ICE = [0.90, 0.94, 0.97]
const BIOME_FALLBACK: [number, number, number] = [0.44, 0.40, 0.32]

// The raster composer and cube shader share the same reflectance model.
// Land reflectance is affine in the input biome tint at any given height.
export const surfaceOptics = { ice: ICE, lake: LAKE, bare: BIOME_FALLBACK, lakeMix: 0.8, iceBlend: 0.9 }
const rockFraction = (m: number) => 0.55 * smoothstep((m - 2200) / 2000)
const snowFraction = (m: number) => 0.88 * smoothstep((m - 4200) / 1400)

/** RGB is the additive contribution, alpha the remaining share of biome colour. */
export function surfaceRamp(heightM: number): [number, number, number, number] {
  if (heightM <= 0) return [...oceanReflectance(-heightM), 0]
  const rock = rockFraction(heightM), snow = snowFraction(heightM)
  const channel = (c: number) => ROCK[c] * rock * (1 - snow) + SNOW[c] * snow
  return [channel(0), channel(1), channel(2), (1 - rock) * (1 - snow)]
}

/** Biome name → satellite reflectance triple, single source with the server. */
export function satelliteBiomeRgb(name: string, tables: PaletteTables): [number, number, number] {
  return [...(biomeTint(name, tables) ?? BIOME_FALLBACK)]
}

/** Everything the worker needs to compose one surface picture off the main
 *  thread: the truth blob, the bake-resolution cell-id map, and the mesh's
 *  per-cell channels as parallel arrays (ids are cell.id, not indices). */
export interface SurfaceJob {
  blob: Blob
  width: number
  height: number
  seaLevelM: number
  elevMinM: number
  elevMaxM: number
  cellIdMap: Uint32Array
  ids: Uint32Array
  exchange?: ClimateRasterTerrain | null
  land: Uint8Array
  lake: Uint8Array
  ice: Float32Array
  biome: string[]
  tables: PaletteTables
  prevRgba?: Uint8Array
  prevTables?: PaletteTables
  /** Coarse-stage elevation override (exchange raster sampled to job dims);
   *  skips the truth decode so a coarse satellite picture lands early. */
  coarseFinal?: Float32Array
  climate?: { tempC: Float32Array; rainMm: Float32Array }
}

/** Decode + rasterize + compose + flip to the south-first base-picture
 *  convention.  Runs in the composer worker; the main thread only uploads. */
export async function processSurfaceJob(job: SurfaceJob): Promise<Uint8Array> {
  const { width, height } = job
  const truth = job.coarseFinal
    ? { values: job.coarseFinal, width: job.width, height: job.height }
    : await readElevationPng(job.blob, job.elevMinM, job.elevMaxM)
  const byId = new Map<number, number>()
  for (let i = 0; i < job.ids.length; i++) byId.set(job.ids[i], i)
  const n = width * height
  const dry = new Uint8Array(n)
  const iceCover = new Float32Array(n)
  const biomeRgb = new Float32Array(n * 3)
  const input: SurfaceRaster = {
    width, height,
    finalM: new Float32Array(n),
    baseM: new Float32Array(n),
    landMask: new Uint8Array(n),
    lake: new Uint8Array(n),
    biomeRgb,
    seaLevelM: job.seaLevelM,
    iceBlend: surfaceOptics.iceBlend,
  }
  const climate = job.climate
  const tints = job.biome.map((name, i) => climate
    ? landTint(name, job.tables, climate.tempC[i], climate.rainMm[i])
    : satelliteBiomeRgb(name, job.tables))
  // Convert before filtering. A kilometre of ice and 50 m are both opaque.
  const coverage = job.ice.map(iceCoverage)
  const heightAt = job.exchange && rasterHeightAboveSea(job.exchange, width, height)
  const nearby = coastalSource(width, height, job.ids.length,
    (x, y) => byId.get(job.cellIdMap[y * width + x]) ?? -1, i => !!job.land[i] && !job.lake[i])
  const fx = truth.width / width
  const fy = truth.height / height
  for (let py = 0; py < height; py++) {
    for (let px = 0; px < width; px++) {
      const i = py * width + px
      const ci = byId.get(job.cellIdMap[i])
      if (ci === undefined) continue
      const final = job.coarseFinal ? job.coarseFinal[i]
        : interpolate(truth, (px + 0.5) * fx - 0.5, (py + 0.5) * fy - 0.5, true)
      const relative = heightAt ? heightAt(px, py) : final - job.seaLevelM
      input.finalM[i] = final
      input.baseM[i] = relative + job.seaLevelM
      input.landMask[i] = job.land[ci]
      input.lake[i] = job.lake[ci]
      if (!aboveSea(relative)) continue
      const source = job.land[ci] ? ci : nearby(px, py)
      dry[i] = Number(source >= 0 && !job.lake[ci])
      iceCover[i] = coverage[source] ?? 0
      const rgb = tints[source] ?? BIOME_FALLBACK
      biomeRgb[i * 3] = rgb[0]
      biomeRgb[i * 3 + 1] = rgb[1]
      biomeRgb[i * 3 + 2] = rgb[2]
    }
  }
  softenLand(biomeRgb, width, height, dry, { iceCover, cellCount: job.ids.length })
  extendLakes(input.lake, width, i => !!input.landMask[i] && input.baseM[i] <= job.seaLevelM)
  const north = renderSurface({ ...input, iceCover })
  // Base pictures are stored south-first (truth-bake convention).
  const stride = width * 4
  const rgba = new Uint8Array(north.length)
  for (let y = 0; y < height; y++) {
    rgba.set(north.subarray((height - 1 - y) * stride, (height - y) * stride), y * stride)
  }
  return rgba
}

/** RGBA bytes of the satellite surface picture, row 0 = north (as the truth). */
export function composeSurface(input: SurfaceComposerInput, useLandMask = false): Uint8Array {
  return renderSurface(input, useLandMask)
}

function renderSurface(input: SurfaceComposerInput | (SurfaceRaster & { iceCover: Float32Array }), useLandMask = false): Uint8Array {
  const { width, height, finalM, baseM, landMask, lake, biomeRgb, seaLevelM, iceBlend } = input
  const out = new Uint8Array(width * height * 4)
  for (let i = 0; i < width * height; i++) {
    const base = baseM[i]
    const land = useLandMask ? landMask[i] : base > seaLevelM ? 1 : 0
    const depth = Math.max(seaLevelM - base, 0)
    let r: number
    let g: number
    let b: number
    if (land) {
      const above = Math.max(finalM[i] - seaLevelM, 0)
      if (biomeRgb) {
        r = biomeRgb[i * 3]
        g = biomeRgb[i * 3 + 1]
        b = biomeRgb[i * 3 + 2]
      } else {
        const t = smoothstep(above / 3000)
        r = BARE_LOW[0] + (BARE_HIGH[0] - BARE_LOW[0]) * t
        g = BARE_LOW[1] + (BARE_HIGH[1] - BARE_LOW[1]) * t
        b = BARE_LOW[2] + (BARE_HIGH[2] - BARE_LOW[2]) * t
      }
      const rockMix = rockFraction(above)
      r = r * (1 - rockMix) + ROCK[0] * rockMix
      g = g * (1 - rockMix) + ROCK[1] * rockMix
      b = b * (1 - rockMix) + ROCK[2] * rockMix
      const snowMix = snowFraction(above)
      r = r * (1 - snowMix) + SNOW[0] * snowMix
      g = g * (1 - snowMix) + SNOW[1] * snowMix
      b = b * (1 - snowMix) + SNOW[2] * snowMix
    } else {
      const oc = oceanReflectance(depth)
      r = oc[0]
      g = oc[1]
      b = oc[2]
    }
    if (lake[i] && landMask[i]) {
      const mix = surfaceOptics.lakeMix
      r = r * (1 - mix) + LAKE[0] * mix
      g = g * (1 - mix) + LAKE[1] * mix
      b = b * (1 - mix) + LAKE[2] * mix
    }
    const fraction = 'iceCover' in input ? input.iceCover[i] : iceCoverage(input.iceM[i])
    const iceMix = fraction * iceBlend * land
    r = r * (1 - iceMix) + ICE[0] * iceMix
    g = g * (1 - iceMix) + ICE[1] * iceMix
    b = b * (1 - iceMix) + ICE[2] * iceMix
    out[i * 4] = Math.round(clamp01(r) * 255)
    out[i * 4 + 1] = Math.round(clamp01(g) * 255)
    out[i * 4 + 2] = Math.round(clamp01(b) * 255)
    out[i * 4 + 3] = 255
  }
  return out
}
/** Instant approximate recolor of an already-composed picture: flat biome
 *  interiors whose packed RGB matches an old reflectance triple are remapped to
 *  the new triple while the full recompose runs.  Ramps/boundaries keep the old
 *  palette until the final picture arrives (declared progressive refinement). */
export function remapReflectance(
  rgba: Uint8Array,
  changes: ReadonlyArray<readonly [number, number]>,
): Uint8Array {
  if (!changes.length) return rgba
  const map = new Map<number, number>(changes)
  const view = new Uint32Array(rgba.buffer, rgba.byteOffset, rgba.length / 4)
  const out = new Uint8Array(rgba.length)
  const outView = new Uint32Array(out.buffer)
  for (let i = 0; i < view.length; i++) {
    const hit = map.get(view[i])
    outView[i] = hit === undefined ? view[i] : hit
  }
  return out
}

/** Pack an RGB triple the way composeSurface writes it (little-endian RGBA). */
export function packRgb(t: readonly [number, number, number]): number {
  const r = Math.round(Math.min(1, Math.max(0, t[0])) * 255)
  const g = Math.round(Math.min(1, Math.max(0, t[1])) * 255)
  const b = Math.round(Math.min(1, Math.max(0, t[2])) * 255)
  return (255 << 24) | (b << 16) | (g << 8) | r
}
