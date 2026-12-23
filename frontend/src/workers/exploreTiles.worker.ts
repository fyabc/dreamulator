/**
 * Explore tile worker for the Cesium globe. It owns the elevation rasters
 * (exchange first, truth when it arrives), the mesh cell channels and a cache of
 * refinement-repository windows, and answers two kinds of tile job:
 *
 * - `heights`: terrain samples in metres above the ellipsoid, ocean clamped to
 *   sea level, refined tiles preferred where the repository covers them.
 * - `imagery`: RGBA tiles composed by the shared client satellite composer, so
 *   refined and unrefined ground (and sea) use exactly one colour source.
 *
 * Refinement is cached per REPOSITORY tile, not per camera view: the status
 * endpoint lists the covered tile boxes once, each box is fetched at most once,
 * and every Cesium tile at every level samples the same cached windows. Rendered
 * refinement therefore never changes or disappears while zooming, and unrefined
 * ground never queries the repository at all.
 *
 * The 8K truth decode lives here rather than on the main thread: the render
 * thread stays free, and a remount never duplicates the raster.
 */

import { interpolate, readElevationPng, readNpyFloat32, type ElevationRaster } from '../viewers/packs/elevationRaster'
import { composeSurface, type PaletteTables } from '../viewers/map/surfaceComposer'
import { exploreCoverage, explorePixel, exploreWindow, intersects, type CoverageBox } from '../viewers/explore/exploreRefinement'
import { lonLatToKm, type PackWindow } from '../viewers/packs/packCoords'
import { recipe } from '../td-core/tdRecipe'
import {
  GROUND_COVER_KIND_BASE,
  type ExploreCellChannels, type ExploreRectangle, type ExploreTileMessage, type ExploreWorkerRequest,
} from '../viewers/explore/exploreTileProtocol'

const KM_PER_DEG_LAT = 110.57
const KM_PER_DEG_LON = 111.32
const REPO_FETCH_CONCURRENCY = 6
const REPO_TILE_CACHE_LIMIT = 512

interface Field {
  width: number
  height: number
  /** Bilinear metres at a geographic point; longitude wraps, latitude clamps. */
  at(lon: number, lat: number): number
}

interface RefinedMip {
  values: Float32Array
  width: number
  height: number
  cellKm: number
}

interface RefinedWindow extends PackWindow {
  nativeWeight?: CoverageBox['nativeWeight']
  /** Area-averaged pyramid for coarse LOD sampling (mip 0 = native window). */
  mips: RefinedMip[]
  /** Last mip selection for this window (tile jobs call windowAt thousands of
   *  times with one footprint; avoids recomputing the mip search each call). */
  lastFootprintKm: number
  lastMip: RefinedMip
}

type CellChannels = ExploreCellChannels
type HeightRectangle = ExploreRectangle & { waitRefine?: boolean }
type TileMessage = ExploreTileMessage
type InMessage = ExploreWorkerRequest

let exchange: Field | null = null
let truth: Field | null = null
let sourcePixelKm = 20
let seaLevelM = 0
let radiusKm = 6371
let elevMinM = -1
let elevMaxM = 1
let cellIdMap: Uint32Array | null = null
let colorField: Float32Array | null = null
/** Per-cell forest density (0..1) on the same grid as the color field; drives
 *  both tree scatter acceptance and the canopy shading painted into imagery. */
let forestField: Float32Array | null = null
/** Per-cell sea-level-referenced temperature (°C) field and precipitation field
 *  on the same grid as the color field, for the explorer snowline. Null when
 *  the world carries no climate data. */
let tempSeaField: Float32Array | null = null
let precipField: Float32Array | null = null
let cellMapWidth = 0
let cellMapHeight = 0
let byId = new Map<number, number>()
let cells: CellChannels | null = null
let tables: PaletteTables | null = null
let repoUrl: string | null = null
let tier = '90m'
let coverage: CoverageBox[] = []
const repoTileCache = new Map<string, RefinedWindow | null>()
const repoTileInflight = new Map<string, Promise<RefinedWindow | null>>()
let repoActive = 0
const repoWaiters: Array<() => void> = []
let repoReloadTimer: ReturnType<typeof setTimeout> | null = null

/** Coalesces refinement-window arrivals into one cache invalidation and one
 *  provider reload message; a jump prefetches several windows at once and
 *  clearing the tile caches per arrival used to throw away freshly composed
 *  tiles several times in a row. */
function scheduleRepoReload(): void {
  if (repoReloadTimer !== null) return
  repoReloadTimer = setTimeout(() => {
    repoReloadTimer = null
    clearTileCaches('all')
    self.postMessage({
      type: 'repoWindow',
      stats: { ...stats, repoAvailable: coverage.length > 0, truthReady: truth !== null },
    })
  }, 150)
}
// Version-stamped LRU tile caches: coarse tiles (and recent mid-level tiles) are
// reused across provider reloads (truth arrival, palette/grid changes, LOD
// returns) instead of recomposing from the rasters every request.
const heightTileCache = new Map<string, Float32Array>()
const imageryTileCache = new Map<string, Uint8Array>()
const meshTileCache = new Map<string, ArrayBuffer>()
let heightTileVersion = 0
let imageryTileVersion = 0
const HEIGHT_TILE_CACHE_MAX = 600
const IMAGERY_TILE_CACHE_MAX = 480
const MESH_TILE_CACHE_MAX = 320
function cacheGet<T>(cache: Map<string, T>, key: string): T | undefined {
  const value = cache.get(key)
  if (value !== undefined) { cache.delete(key); cache.set(key, value) }
  return value
}
function cachePut<T>(cache: Map<string, T>, key: string, value: T, max: number): void {
  cache.delete(key)
  cache.set(key, value)
  while (cache.size > max) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
}
function clearTileCaches(what: 'heights' | 'imagery' | 'all'): void {
  if (what !== 'imagery') { heightTileCache.clear(); meshTileCache.clear(); heightTileVersion++ }
  if (what !== 'heights') { imageryTileCache.clear(); imageryTileVersion++ }
}
const stats = {
  terrainTiles: 0,
  imageryTiles: 0,
  refinedTiles: 0,
  refinedFetches: 0,
  refinedFetchMs: 0,
  imageryMs: 0,
  terrainMs: 0,
  truthDecodeMs: 0,
  exchangeDecodeMs: 0,
  repoAvailable: false,
  truthReady: false,
}

/** Float32 raster field (exchange: small enough to keep decoded). */
function floatField(raster: ElevationRaster): Field {
  return {
    width: raster.width,
    height: raster.height,
    at(lon, lat) {
      const x = (lon + 180) / 360 * raster.width - 0.5
      const y = (90 - lat) / 180 * raster.height - 0.5
      return interpolate(raster, x, y, true)
    },
  }
}

/** Quantized raster field: the 8K truth is kept as 16-bit samples (half the
 *  memory of Float32) and decoded per sample, which is exact for the PNG scale. */
function quantizedField(raster: ElevationRaster, depth: 8 | 16, min: number, max: number): Field {
  const scale = (max - min) / (depth === 16 ? 65535 : 255)
  const samples = new Uint16Array(raster.values.length)
  for (let i = 0; i < samples.length; i++) {
    samples[i] = Math.max(0, Math.min(65535, Math.round((raster.values[i] - min) / scale)))
  }
  const w = raster.width
  const h = raster.height
  const value = (col: number, row: number) => min + samples[row * w + col] * scale
  return {
    width: w,
    height: h,
    at(lon, lat) {
      const x = (lon + 180) / 360 * w - 0.5
      const y = (90 - lat) / 180 * h - 0.5
      const cx = ((x % w) + w) % w
      const cy = Math.max(0, Math.min(h - 1, y))
      const x0 = Math.floor(cx)
      const x1 = (x0 + 1) % w
      const y0 = Math.floor(cy)
      const y1 = Math.min(h - 1, y0 + 1)
      const tx = cx - x0
      const ty = cy - y0
      const top = value(x0, y0) * (1 - tx) + value(x1, y0) * tx
      const bottom = value(x0, y1) * (1 - tx) + value(x1, y1) * tx
      return top * (1 - ty) + bottom * ty
    },
  }
}

/** Per-biome tree scatter spec: density (0..1), typical height (m), conifer,
 *  and the billboard sprite kinds used for that biome (0-4 CommonTree_1..5,
 *  5-9 Pine_1..5). */
interface TreeSpecies {
  density: number
  height: number
  conifer: boolean
  models: number[]
}
const TREE_SPECIES: Record<string, TreeSpecies> = {
  tropical_rainforest: { density: 0.95, height: 16, conifer: false, models: [4, 0, 1, 2, 3] },
  tropical_seasonal_forest: { density: 0.8, height: 14, conifer: false, models: [0, 1, 4, 2, 3] },
  tropical_savanna: { density: 0.18, height: 7, conifer: false, models: [1, 4, 3, 2] },
  temperate_rainforest: { density: 0.95, height: 15, conifer: true, models: [5, 6, 8, 7, 9] },
  temperate_forest: { density: 0.85, height: 13, conifer: false, models: [0, 1, 2, 4, 3] },
  temperate_grassland: { density: 0.035, height: 6, conifer: false, models: [1, 3, 4, 2] },
  boreal_forest: { density: 0.8, height: 12, conifer: true, models: [5, 6, 7, 8, 9] },
  taiga: { density: 0.65, height: 11, conifer: true, models: [5, 6, 7, 8, 9] },
  tundra: { density: 0.02, height: 4, conifer: true, models: [8, 9] },
  boreal_shrubland: { density: 0.12, height: 4, conifer: true, models: [8, 9] },
  alpine: { density: 0.015, height: 4, conifer: true, models: [7, 8, 9] },
  tropical_desert: { density: 0, height: 0, conifer: false, models: [] },
  temperate_desert: { density: 0, height: 0, conifer: false, models: [] },
  polar_ice: { density: 0, height: 0, conifer: false, models: [] },
  ice: { density: 0, height: 0, conifer: false, models: [] },
}

/** Per-biome ground-cover scatter spec: acceptance probabilities per cell for
 *  grass cards (models 0-5: single/pair/trio/strips), shrubs (bush/fern/flower
 *  models 6-10) and rocks (models 11-13), plus typical height multipliers. */
interface GroundCoverRule {
  grass: number
  grassModels: number[]
  shrub: number
  shrubModels: number[]
  rock: number
  grassScale?: number
  shrubScale?: number
  rockScale?: number
}
/** Per-biome dryness (0 lush .. 1 straw) shared with the grass card tint. */
const GROUND_COVER_DRY: Record<string, number> = {
  tropical_rainforest: 0.05,
  tropical_seasonal_forest: 0.2,
  tropical_savanna: 0.9,
  temperate_rainforest: 0.1,
  temperate_forest: 0.18,
  temperate_grassland: 0.35,
  boreal_forest: 0.25,
  taiga: 0.3,
  tundra: 0.65,
  boreal_shrubland: 0.55,
  alpine: 0.35,
  tropical_desert: 1,
  temperate_desert: 0.95,
  polar_ice: 1,
  ice: 1,
}
const GROUND_COVER_FALLBACK: GroundCoverRule = {
  grass: 0.2, grassModels: [0, 1, 2], shrub: 0.08, shrubModels: [6], rock: 0.2,
}
const GROUND_COVER_RULES: Record<string, GroundCoverRule> = {
  tropical_rainforest: { grass: 0.34, grassModels: [5, 3, 2, 0, 5], grassScale: 1.0, shrub: 0.28, shrubModels: [8, 8, 6, 7, 10], shrubScale: 1.05, rock: 0.06 },
  tropical_seasonal_forest: { grass: 0.5, grassModels: [3, 5, 4, 1, 3], shrub: 0.18, shrubModels: [6, 7, 8, 9], rock: 0.07 },
  tropical_savanna: { grass: 0.8, grassModels: [4, 3, 5, 3, 0], grassScale: 1.05, shrub: 0.07, shrubModels: [6, 7, 9], rock: 0.06 },
  temperate_rainforest: { grass: 0.55, grassModels: [4, 5, 3, 1, 4], shrub: 0.24, shrubModels: [8, 8, 6, 7], rock: 0.09 },
  temperate_forest: { grass: 0.55, grassModels: [3, 5, 4, 1, 5], shrub: 0.16, shrubModels: [6, 7, 8, 9], rock: 0.08 },
  temperate_grassland: { grass: 0.84, grassModels: [3, 4, 5, 5, 4, 3, 1, 0], shrub: 0.05, shrubModels: [6, 9, 10], rock: 0.06 },
  boreal_forest: { grass: 0.34, grassModels: [3, 0, 1], shrub: 0.18, shrubModels: [8, 6, 7], rock: 0.12 },
  taiga: { grass: 0.26, grassModels: [3, 0, 5, 1], shrub: 0.14, shrubModels: [8, 6], rock: 0.14 },
  tundra: { grass: 0.22, grassModels: [0, 2], grassScale: 0.7, shrub: 0.14, shrubModels: [6, 10], shrubScale: 0.75, rock: 0.34 },
  boreal_shrubland: { grass: 0.5, grassModels: [3, 4, 1, 5], grassScale: 0.8, shrub: 0.26, shrubModels: [6, 7, 8], rock: 0.14 },
  alpine: { grass: 0.16, grassModels: [0, 1], grassScale: 0.65, shrub: 0.06, shrubModels: [6, 8], shrubScale: 0.6, rock: 0.48, rockScale: 1.25 },
  tropical_desert: { grass: 0, grassModels: [], shrub: 0.06, shrubModels: [6], shrubScale: 0.8, rock: 0.35, rockScale: 1.1 },
  temperate_desert: { grass: 0.02, grassModels: [0], grassScale: 0.8, shrub: 0.06, shrubModels: [6], shrubScale: 0.8, rock: 0.38, rockScale: 1.1 },
  polar_ice: { grass: 0, grassModels: [], shrub: 0, shrubModels: [], rock: 0 },
  ice: { grass: 0, grassModels: [], shrub: 0, shrubModels: [], rock: 0 },
}

/** Smooth land-reflectance field over the cell map: water cells carry a land
 *  fallback colour (the composer's ocean branch paints sea from depth anyway), so
 *  bilinear sampling gives satellite-like soft biome transitions instead of hard
 *  cell blocks, while coastlines stay truth/refined-authoritative. */
function buildColorField(): void {
  if (!cellIdMap || !cells || !tables) return
  const n = cellMapWidth * cellMapHeight
  const field = new Float32Array(n * 3)
  const forest = new Float32Array(n)
  const fallback = tables.reflectance.grassland ?? [0.42, 0.4, 0.3]
  const temperature = cells.temperature
  const precipitation = cells.precipitation
  let hasTemp = false
  for (let i = 0; i < temperature.length; i++) {
    if (Number.isFinite(temperature[i])) { hasTemp = true; break }
  }
  const tempSea = hasTemp ? new Float32Array(n).fill(NaN) : null
  const precip = hasTemp && precipitation?.length ? new Float32Array(n).fill(NaN) : null
  for (let i = 0; i < n; i++) {
    const ci = byId.get(cellIdMap[i])
    let rgb = fallback
    let density = 0
    if (ci !== undefined && cells.elevation[ci] > seaLevelM) {
      const name = cells.biome[ci]
      const hit = tables.reflectance[name]
      if (hit) rgb = hit
      else {
        const hex = tables.whittaker[name]
        if (hex) {
          const v = parseInt(hex.slice(1), 16)
          rgb = [((v >> 16) & 255) / 255, ((v >> 8) & 255) / 255, (v & 255) / 255]
        }
      }
      if (!cells.lake[ci] && cells.ice[ci] <= 1) density = TREE_SPECIES[name]?.density ?? 0
    }
    if (ci !== undefined) {
      if (tempSea) {
        const t = temperature[ci]
        // Reference the cell's temperature to sea level so refined terrain can
        // apply the environmental lapse rate per pixel.
        tempSea[i] = Number.isFinite(t) ? t + 0.0065 * Math.max(0, cells.elevation[ci] - seaLevelM) : NaN
      }
      if (precip) {
        const p = precipitation[ci]
        precip[i] = Number.isFinite(p) ? p : NaN
      }
    }
    field[i * 3] = rgb[0]
    field[i * 3 + 1] = rgb[1]
    field[i * 3 + 2] = rgb[2]
    forest[i] = density
  }
  colorField = field
  forestField = forest
  tempSeaField = tempSea
  precipField = precip
}

function cellMapX(lon: number): number {
  return ((((lon + 180) % 360) + 360) % 360) / 360 * (cellMapWidth - 1)
}

function cellMapY(lat: number): number {
  return Math.max(0, Math.min(cellMapHeight - 1, (90 - lat) / 180 * (cellMapHeight - 1)))
}

/** Bilinear sample of a cell-map scalar field; NaN corners are skipped and the
 *  finite weights renormalised so missing climate cells do not punch holes. */
function sampleCellScalar(field: Float32Array, mx: number, my: number): number {
  const x0 = Math.floor(mx)
  const x1 = Math.min(cellMapWidth - 1, x0 + 1)
  const y0 = Math.floor(my)
  const y1 = Math.min(cellMapHeight - 1, y0 + 1)
  const tx = mx - x0
  const ty = my - y0
  let sum = 0
  let wsum = 0
  const w00 = (1 - tx) * (1 - ty), w10 = tx * (1 - ty), w01 = (1 - tx) * ty, w11 = tx * ty
  const v00 = field[y0 * cellMapWidth + x0]
  if (Number.isFinite(v00)) { sum += v00 * w00; wsum += w00 }
  const v10 = field[y0 * cellMapWidth + x1]
  if (Number.isFinite(v10)) { sum += v10 * w10; wsum += w10 }
  const v01 = field[y1 * cellMapWidth + x0]
  if (Number.isFinite(v01)) { sum += v01 * w01; wsum += w01 }
  const v11 = field[y1 * cellMapWidth + x1]
  if (Number.isFinite(v11)) { sum += v11 * w11; wsum += w11 }
  return wsum > 0 ? sum / wsum : NaN
}

/** Fallback mean temperature for worlds without a climate layer: latitude
 *  insolation proxy minus the environmental lapse rate. */
function fallbackTemperature(latRad: number, surfaceM: number): number {
  const s = Math.sin(latRad)
  return 30 - 46 * s * s - 0.0065 * Math.max(0, surfaceM)
}

/** Climate snow cover (0..1) at a point and actual/refined surface height.
 *  Shared by imagery shading and tree scatter so snow-dusted sprites appear
 *  exactly where the ground is painted snowy. `broadFade`/`fineFade` damp the
 *  two world-space noise octaves on coarse tiles (trees use 1/1). */
function snowCoverAt(
  lonDeg: number, latDeg: number, surfaceM: number, slopeTan: number,
  broadFade = 1, fineFade = 1, mx = cellMapX(lonDeg), my = cellMapY(latDeg),
): number {
  const slopeHold = 1 - smoothstepRange(0.55, 1.15, slopeTan)
  if (slopeHold <= 0.001) return 0
  const latRad = latDeg * Math.PI / 180
  const tSea = tempSeaField ? sampleCellScalar(tempSeaField, mx, my) : NaN
  const above = Math.max(0, surfaceM - seaLevelM)
  const temp = Number.isFinite(tSea) ? tSea - 0.0065 * above : fallbackTemperature(latRad, above)
  // Even the coldest noise sample (-1) cannot reach the snow transition.
  const meltC = 1.8, noiseC = 2.2
  if (temp > meltC + noiseC) return 0
  let precipMod = 1
  if (Number.isFinite(tSea) && precipField) {
    const p = sampleCellScalar(precipField, mx, my)
    if (Number.isFinite(p)) precipMod = 0.4 + 0.6 * smoothstepRange(40, 280, p)
  }
  const cosLat = Math.max(0.05, Math.cos(latRad))
  const xKm = lonDeg * KM_PER_DEG_LON * cosLat
  const latKm = latDeg * KM_PER_DEG_LAT
  const snowNoise = (broadFade > 0.01
    ? valueNoise(xKm / 2.4 + 13.1, latKm / 2.4 - 7.7) * 0.65 * broadFade : 0)
    + (fineFade > 0.01
      ? valueNoise(xKm / 0.42 - 3.3, latKm / 0.42 + 9.1) * 0.35 * fineFade : 0)
  const cold = 1 - smoothstepRange(-3.2, meltC, temp + snowNoise * noiseC)
  return Math.max(0, Math.min(1, cold * precipMod * slopeHold))
}

/** Nearest cell-map cell index at a geographic point (shared by lake lookup
 *  and ground-cover biome/surface gates). */
function cellIndexAtDeg(lonDeg: number, latDeg: number): number | undefined {
  if (!cells || !cellIdMap) return undefined
  const mapCol = Math.round(cellMapX(lonDeg))
  const mapRow = Math.round(cellMapY(latDeg))
  return byId.get(cellIdMap[mapRow * cellMapWidth + mapCol])
}

/** Lake water at a geographic point: same nearest-cell-map lookup the imagery
 *  uses for its lake colour, so reflective highlights follow the painted lakes. */
function isLakeAtDeg(lonDeg: number, latDeg: number): boolean {
  const ci = cellIndexAtDeg(lonDeg, latDeg)
  return ci !== undefined && cells!.lake[ci] > 0 && cells!.elevation[ci] > seaLevelM
}

function landColorAt(mx: number, my: number): [number, number, number] {
  const field = colorField!
  const x0 = Math.floor(mx)
  const x1 = Math.min(cellMapWidth - 1, x0 + 1)
  const y0 = Math.floor(my)
  const y1 = Math.min(cellMapHeight - 1, y0 + 1)
  const tx = mx - x0
  const ty = my - y0
  const out: [number, number, number] = [0, 0, 0]
  for (let c = 0; c < 3; c++) {
    const top = field[(y0 * cellMapWidth + x0) * 3 + c] * (1 - tx) + field[(y0 * cellMapWidth + x1) * 3 + c] * tx
    const bottom = field[(y1 * cellMapWidth + x0) * 3 + c] * (1 - tx) + field[(y1 * cellMapWidth + x1) * 3 + c] * tx
    out[c] = top * (1 - ty) + bottom * ty
  }
  return out
}

/** Footprint area-mean of the global surface: never finer than one source pixel,
 *  so parent and child tiles read the same elevation at the same place and LOD
 *  boundaries cannot step in relief colour or geometry (the mip rule the skirt
 *  used, applied to the whole globe). */
function smoothHeight(lon: number, lat: number, footprintKm: number): number {
  const field = truth ?? exchange
  if (!field) return 0
  const box = Math.max(footprintKm, sourcePixelKm)
  const dLon = box / 4 / (KM_PER_DEG_LON * Math.max(0.05, Math.cos(lat * Math.PI / 180)))
  const dLat = box / 4 / KM_PER_DEG_LAT
  return (field.at(lon - dLon, lat - dLat) + field.at(lon + dLon, lat - dLat)
    + field.at(lon - dLon, lat + dLat) + field.at(lon + dLon, lat + dLat)) / 4
}

/** Deterministic world-space value noise in [-1, 1] for surface material grain.
 *  Sampled from absolute lon/lat (converted to km) so neighbouring tiles join
 *  without seams; the hash is a fixed integer mix, independent of session. */
function hash2(ix: number, iy: number): number {
  let n = Math.imul(ix, 374761393) + Math.imul(iy, 668265263)
  n = Math.imul(n ^ (n >>> 13), 1274126177)
  n ^= n >>> 16
  return (n >>> 0) / 2147483647 - 1
}
function valueNoise(xKm: number, yKm: number): number {
  const ix = Math.floor(xKm)
  const iy = Math.floor(yKm)
  const fx = xKm - ix
  const fy = yKm - iy
  const ux = fx * fx * (3 - 2 * fx)
  const uy = fy * fy * (3 - 2 * fy)
  const a = hash2(ix, iy)
  const b = hash2(ix + 1, iy)
  const c = hash2(ix, iy + 1)
  const d = hash2(ix + 1, iy + 1)
  return a + (b - a) * ux + (c - a) * uy + (a - b - c + d) * ux * uy
}
function fbm2(xKm: number, yKm: number): number {
  return (valueNoise(xKm, yKm) * 0.57 + valueNoise(xKm * 2.13 + 17.3, yKm * 2.13 - 9.1) * 0.29
    + valueNoise(xKm * 4.37 - 5.7, yKm * 4.37 + 3.9) * 0.14)
}

function smoothstepRange(e0: number, e1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - e0) / (e1 - e0)))
  return t * t * (3 - 2 * t)
}

/** Forest density at a geographic point: bilinear biome tree density times a
 *  world-space patchiness field (3.4 km clearings plus 1.15 km gaps). Scatter
 *  acceptance and imagery canopy shading both read this same field, so the
 *  visible canopy patches and the actually planted trees agree. */
function forestPatchKm(lonKm: number, latKm: number): number {
  const n1 = valueNoise(lonKm / 3.4 + 31.7, latKm / 3.4 - 12.9)
  const n2 = valueNoise(lonKm / 1.15 - 7.3, latKm / 1.15 + 22.1)
  const v = 0.68 * n1 + 0.32 * n2
  return 0.32 + 0.68 * smoothstepRange(-0.35, 0.35, v)
}

function forestBaseAt(mx: number, my: number): number {
  const field = forestField
  if (!field) return 0
  const x0 = Math.floor(mx)
  const x1 = Math.min(cellMapWidth - 1, x0 + 1)
  const y0 = Math.floor(my)
  const y1 = Math.min(cellMapHeight - 1, y0 + 1)
  const tx = mx - x0
  const ty = my - y0
  const top = field[y0 * cellMapWidth + x0] * (1 - tx) + field[y0 * cellMapWidth + x1] * tx
  const bottom = field[y1 * cellMapWidth + x0] * (1 - tx) + field[y1 * cellMapWidth + x1] * tx
  return top * (1 - ty) + bottom * ty
}

function forestCoverAt(lon: number, lat: number): number {
  const base = forestBaseAt(cellMapX(lon), cellMapY(lat))
  if (base <= 0.005) return 0
  const cosLat = Math.max(0.05, Math.cos(lat * Math.PI / 180))
  const patch = forestPatchKm(lon * KM_PER_DEG_LON * cosLat, lat * KM_PER_DEG_LAT)
  return Math.max(0, Math.min(1, base * patch))
}

/** Forest species at a point: the nearest raster pixel with a tree-bearing
 *  biome, preferring the rounded pixel and falling back to the bilinear corners
 *  (plus one-pixel neighbours) when the rounded pixel is a zero-density ice /
 *  water cell. Without this fallback the bilinear transition band would be
 *  left empty because one corner is ice, producing a hard straight forest edge
 *  along coarse biome-pixel boundaries. */
function forestSpecAt(lon: number, lat: number): TreeSpecies | null {
  if (!cells || !cellIdMap || !forestField) return null
  const mx = cellMapX(lon)
  const my = cellMapY(lat)
  const rx = Math.max(0, Math.min(cellMapWidth - 1, Math.round(mx)))
  const ry = Math.max(0, Math.min(cellMapHeight - 1, Math.round(my)))
  const x0 = Math.floor(mx), x1 = Math.min(cellMapWidth - 1, x0 + 1)
  const y0 = Math.floor(my), y1 = Math.min(cellMapHeight - 1, y0 + 1)
  const candidates: Array<[number, number]> = [
    [rx, ry], [x0, y0], [x1, y0], [x0, y1], [x1, y1],
    [Math.max(0, rx - 1), ry], [Math.min(cellMapWidth - 1, rx + 1), ry],
    [rx, Math.max(0, ry - 1)], [rx, Math.min(cellMapHeight - 1, ry + 1)],
  ]
  let best: TreeSpecies | null = null
  let bestScore = 0
  for (const [px, py] of candidates) {
    const pi = py * cellMapWidth + px
    const score = forestField[pi]
    if (score <= bestScore) continue
    const ci = byId.get(cellIdMap[pi])
    if (ci === undefined || cells.elevation[ci] <= seaLevelM || cells.lake[ci] || cells.ice[ci] > 1) continue
    const spec = TREE_SPECIES[cells.biome[ci]]
    if (!spec || spec.density <= 0) continue
    best = spec
    bestScore = score
    // The rounded pixel already has a valid forest biome: stop at the first
    // candidate that matches the bilinear neighbourhood's strongest signal.
    if (px === rx && py === ry) break
  }
  return best
}

/** Tile ground span (km) from its radian rectangle, for footprint sizing. */
function tileSpanKm(job: HeightRectangle): number {
  const centerLat = (job.north + job.south) / 2
  return Math.max((job.east - job.west) * Math.cos(centerLat), job.north - job.south) * radiusKm
}

/** Build an area-averaged mip pyramid (2x box filter per level) for a refined
 *  window so coarse tiles sample a coarse outline instead of aliased points. */
function buildMips(values: Float32Array, width: number, height: number, cellKm: number): RefinedMip[] {
  const mips: RefinedMip[] = [{ values, width, height, cellKm }]
  let cur = mips[0]
  while (cur.width > 16 && cur.height > 16 && mips.length < 8) {
    const w = Math.max(1, Math.floor(cur.width / 2))
    const h = Math.max(1, Math.floor(cur.height / 2))
    const next = new Float32Array(w * h)
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const x0 = x * 2, y0 = y * 2
        const x1 = Math.min(cur.width - 1, x0 + 1)
        const y1 = Math.min(cur.height - 1, y0 + 1)
        next[y * w + x] = (cur.values[y0 * cur.width + x0] + cur.values[y0 * cur.width + x1]
          + cur.values[y1 * cur.width + x0] + cur.values[y1 * cur.width + x1]) / 4
      }
    }
    cur = { values: next, width: w, height: h, cellKm: cur.cellKm * 2 }
    mips.push(cur)
  }
  return mips
}

/** Catmull-Rom cubic interpolation across four samples at unit spacing. */
function catmullRom(p0: number, p1: number, p2: number, p3: number, t: number): number {
  const t2 = t * t
  const t3 = t2 * t
  return 0.5 * (2 * p1 + (-p0 + p2) * t
    + (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2
    + (-p0 + 3 * p1 - 3 * p2 + p3) * t3)
}

/** Sample of the mip whose cell size best matches the tile footprint
 *  (area-averaged outline at coarse tiles; native window near the ground).
 *  Bilinear by default; `cubic` uses Catmull-Rom so slopes stay continuous
 *  across DEM cell boundaries (a piecewise-linear surface makes normals jump
 *  at every grid line, visible as a net/facet pattern at close range). */
function windowAt(window: RefinedWindow, lon: number, lat: number, footprintKm = 0, cubic = false): number {
  let mip = window.lastMip
  if (footprintKm !== window.lastFootprintKm) {
    mip = window.mips[0]
    if (footprintKm > mip.cellKm && window.mips.length > 1) {
      let best = Infinity
      for (const candidate of window.mips) {
        const ratio = Math.abs(Math.log2(candidate.cellKm / footprintKm))
        if (ratio < best) { best = ratio; mip = candidate }
      }
    }
    window.lastFootprintKm = footprintKm
    window.lastMip = mip
  }
  const pixel = explorePixel(window, lon, lat, mip.width, mip.height)
  if (!pixel) return NaN
  const { col, row } = pixel
  const x0 = Math.floor(col)
  const y0 = Math.floor(row)
  const tx = col - x0
  const ty = row - y0
  const mw = mip.width
  const mh = mip.height
  const at = (x: number, y: number) => mip.values[y * mw + x]
  if (!cubic) {
    const x1 = Math.min(mw - 1, x0 + 1)
    const y1 = Math.min(mh - 1, y0 + 1)
    const top = at(x0, y0) * (1 - tx) + at(x1, y0) * tx
    const bottom = at(x0, y1) * (1 - tx) + at(x1, y1) * tx
    return top * (1 - ty) + bottom * ty
  }
  const xm1 = x0 > 0 ? x0 - 1 : 0
  const x1 = x0
  const x2 = x0 + 1 < mw ? x0 + 1 : mw - 1
  const x3 = x2 + 1 < mw ? x2 + 1 : mw - 1
  const ym1 = y0 > 0 ? y0 - 1 : 0
  const y1 = y0
  const y2 = y0 + 1 < mh ? y0 + 1 : mh - 1
  const y3 = y2 + 1 < mh ? y2 + 1 : mh - 1
  const rowM1 = catmullRom(at(xm1, ym1), at(x1, ym1), at(x2, ym1), at(x3, ym1), tx)
  const row0 = catmullRom(at(xm1, y1), at(x1, y1), at(x2, y1), at(x3, y1), tx)
  const row1 = catmullRom(at(xm1, y2), at(x1, y2), at(x2, y2), at(x3, y2), tx)
  const row2 = catmullRom(at(xm1, y3), at(x1, y3), at(x2, y3), at(x3, y3), tx)
  return catmullRom(rowM1, row0, row1, row2, ty)
}

async function acquireRepoSlot(): Promise<void> {
  if (repoActive < REPO_FETCH_CONCURRENCY) {
    repoActive++
    return
  }
  await new Promise<void>(resolve => repoWaiters.push(resolve))
  repoActive++
}

function releaseRepoSlot(): void {
  repoActive--
  repoWaiters.shift()?.()
}

/** One fetch per repository tile, cached for the session (the repository is
 *  immutable until its fingerprint invalidates, which reloads the page). Every
 *  Cesium tile at every level samples these same windows, so rendered refinement
 *  is stable across zooming. */
async function repoTileWindow(box: CoverageBox): Promise<RefinedWindow | null> {
  const cached = repoTileCache.get(box.id)
  if (cached !== undefined) return cached
  const pending = repoTileInflight.get(box.id)
  if (pending) return pending
  const frame = exploreWindow(box, radiusKm)
  const targetPerKm = recipe.pixelsPerCell / recipe.coarseKm[tier]
  let pxX = Math.max(64, Math.round(frame.extentKmX * targetPerKm))
  let pxY = Math.max(64, Math.round(frame.extentKmY * targetPerKm))
  const maxPx = Math.max(pxX, pxY)
  if (maxPx > 1024) {
    pxX = Math.max(64, Math.floor(pxX * 1024 / maxPx))
    pxY = Math.max(64, Math.floor(pxY * 1024 / maxPx))
  }
  let urlFrame = frame
  let size = Math.max(129, Math.min(1024, Math.round(Math.max(frame.extentKmX, frame.extentKmY) * targetPerKm)))
  let params = new URLSearchParams()
  if (!box.load) {
    // Repository boxes: request the exact geographic rectangle with an
    // isotropic pixel pitch and persisted-only clipping, so sub-pixel edges do
    // not trigger expensive truth fallback tiles in neighbouring files.
    const pitchKm = frame.extentKmX / pxX
    pxY = Math.max(64, Math.min(1024, Math.round(frame.extentKmY / pitchKm)))
    const servedY = pxY * pitchKm
    urlFrame = { ...frame, extentKmY: servedY }
    size = pxX
    params = new URLSearchParams({
      lat: String(frame.centerLat), lon: String(frame.centerLon),
      span_km: String(frame.extentKmX), span_km_y: String(servedY),
      size: String(pxX), size_y: String(pxY), tier,
      persisted_only: '1',
    })
  }
  const task = (async () => {
    await acquireRepoSlot()
    const started = performance.now()
    try {
      let raster: ElevationRaster | null
      if (box.load) raster = await box.load(frame, size)
      else {
        if (!repoUrl) return null
        const response = await fetch(`${repoUrl}${repoUrl.includes('?') ? '&' : '?'}${params}`)
        if (response.status === 204 || !response.ok) return null
        raster = await readNpyFloat32(await response.blob())
      }
      if (!raster) return null
      const { values, width, height } = raster
      stats.refinedFetches++
      stats.refinedFetchMs += performance.now() - started
      const usedFrame = box.load ? frame : urlFrame
      const cellKm = Math.min(usedFrame.extentKmX / Math.max(1, width - 1), usedFrame.extentKmY / Math.max(1, height - 1))
      const mips = buildMips(values, width, height, cellKm)
      return {
        ...usedFrame, nativeWeight: box.nativeWeight,
        mips,
        lastFootprintKm: -1,
        lastMip: mips[0],
      }
    } catch {
      return null
    } finally {
      releaseRepoSlot()
    }
  })()
  repoTileInflight.set(box.id, task)
  const result = await task
  repoTileInflight.delete(box.id)
  repoTileCache.set(box.id, result)
  if (repoTileCache.size > REPO_TILE_CACHE_LIMIT) {
    const oldest = repoTileCache.keys().next().value
    if (oldest !== undefined) repoTileCache.delete(oldest)
  }
  return result
}

/** Repository windows intersecting a Cesium tile; empty outside coverage, so
 *  unrefined ground never touches the network. */
async function refinedWindows(job: HeightRectangle, waitRefine = false): Promise<RefinedWindow[]> {
  if (!coverage.length) return []
  const west = job.west * 180 / Math.PI
  const east = job.east * 180 / Math.PI
  const south = job.south * 180 / Math.PI
  const north = job.north * 180 / Math.PI
  const hits = coverage.filter(box => intersects(box, west, east, south, north))
  if (!hits.length) return []
  // Tiles down to the immediate parent of refined content (≈600 km, level 6)
  // always sample refinement, so zooming out one level does not drop the detail
  // that the child tiles just showed. Coarser continent-scale tiles only sample
  // it when refined coverage is substantial, protecting entry loading time.
  if (tileSpanKm(job) > 600) {
    const tileArea = Math.max(1e-12, (east - west) * (north - south))
    let covered = 0
    for (const box of hits) {
      covered += Math.max(0, Math.min(east, box.lonMax) - Math.max(west, box.lonMin))
        * Math.max(0, Math.min(north, box.latMax) - Math.max(south, box.latMin))
    }
    if (covered / tileArea < 0.25) return []
  }
  if (waitRefine || job.waitRefine) {
    const windows = await Promise.all(hits.map(box => repoTileWindow(box)))
    return windows.filter((w): w is RefinedWindow => w !== null)
  }
  // Non-blocking path for globe tiles: use cached windows immediately and
  // start any missing fetches in the background. When a window lands the
  // worker clears tile caches and posts repoWindow; the main thread replaces
  // the providers so tiles upgrade from coarse to refined instead of holding
  // the whole first frame behind multi-second repository queries.
  const windows: RefinedWindow[] = []
  for (const box of hits) {
    const cached = repoTileCache.get(box.id)
    if (cached === undefined) {
      // Only the non-blocking path has handed out a coarse result. A
      // prefetch or a landing that waited for the window has nothing to
      // replace, unless a tile also missed the same in-flight request.
      void repoTileWindow(box).then(result => {
        if (result) scheduleRepoReload()
      })
    } else if (cached) {
      windows.push(cached)
    }
  }
  return windows
}

/** Derivative of the Catmull-Rom cubic with respect to t (unit sample spacing). */
function catmullRomDeriv(p0: number, p1: number, p2: number, p3: number, t: number): number {
  const c1 = -p0 + p2
  const c2 = 2 * p0 - 5 * p1 + 4 * p2 - p3
  const c3 = -p0 + 3 * p1 - 3 * p2 + p3
  return 0.5 * (c1 + 2 * c2 * t + 3 * c3 * t * t)
}

/** Cubic value plus terrain gradient (m per km east/north) from one window
 *  sample. Catmull-Rom keeps the slope continuous across DEM cell boundaries,
 *  so neither vertex normals nor slope-driven surface colour show the refined
 *  grid as flat facets. Used by imagery and terrain normals so refined pixels
 *  get their slope from the refined surface directly. */
function windowAtGradient(
  window: RefinedWindow, lon: number, lat: number, footprintKm: number, cosLat: number, out: Float64Array,
): boolean {
  let mip = window.lastMip
  if (footprintKm !== window.lastFootprintKm) {
    mip = window.mips[0]
    if (footprintKm > mip.cellKm && window.mips.length > 1) {
      let best = Infinity
      for (const candidate of window.mips) {
        const ratio = Math.abs(Math.log2(candidate.cellKm / footprintKm))
        if (ratio < best) { best = ratio; mip = candidate }
      }
    }
    window.lastFootprintKm = footprintKm
    window.lastMip = mip
  }
  const pixel = explorePixel(window, lon, lat, mip.width, mip.height)
  if (!pixel) return false
  const { col, row } = pixel
  const x0 = Math.floor(col)
  const y0 = Math.floor(row)
  const tx = col - x0
  const ty = row - y0
  const mw = mip.width
  const mh = mip.height
  const xm1 = x0 > 0 ? x0 - 1 : 0
  const x1 = x0
  const x2 = x0 + 1 < mw ? x0 + 1 : mw - 1
  const x3 = x2 + 1 < mw ? x2 + 1 : mw - 1
  const ym1 = y0 > 0 ? y0 - 1 : 0
  const y1 = y0
  const y2 = y0 + 1 < mh ? y0 + 1 : mh - 1
  const y3 = y2 + 1 < mh ? y2 + 1 : mh - 1
  const at = (x: number, y: number) => mip.values[y * mw + x]
  const a0 = at(xm1, ym1), a1 = at(x1, ym1), a2 = at(x2, ym1), a3 = at(x3, ym1)
  const b0 = at(xm1, y1), b1 = at(x1, y1), b2 = at(x2, y1), b3 = at(x3, y1)
  const c0 = at(xm1, y2), c1 = at(x1, y2), c2 = at(x2, y2), c3 = at(x3, y2)
  const d0 = at(xm1, y3), d1 = at(x1, y3), d2 = at(x2, y3), d3 = at(x3, y3)
  const r0 = catmullRom(a0, a1, a2, a3, tx)
  const r1 = catmullRom(b0, b1, b2, b3, tx)
  const r2 = catmullRom(c0, c1, c2, c3, tx)
  const r3 = catmullRom(d0, d1, d2, d3, tx)
  const dr0 = catmullRomDeriv(a0, a1, a2, a3, tx)
  const dr1 = catmullRomDeriv(b0, b1, b2, b3, tx)
  const dr2 = catmullRomDeriv(c0, c1, c2, c3, tx)
  const dr3 = catmullRomDeriv(d0, d1, d2, d3, tx)
  out[0] = catmullRom(r0, r1, r2, r3, ty)
  const eastScale = window.projection ? 1 : Math.cos(window.centerLat * Math.PI / 180) / cosLat
  out[1] = catmullRom(dr0, dr1, dr2, dr3, ty) * mip.width * eastScale / window.extentKmX
  // d(value)/d(row) is negated because row grows southward.
  out[2] = -catmullRomDeriv(r0, r1, r2, r3, ty) * mip.height / window.extentKmY
  return Number.isFinite(out[1]) && Number.isFinite(out[2])
}

/** Continuous weight of refinement coverage at a point, feathered inward from
 *  window edges so the procedural coarse-detail fill crossfades instead of
 *  switching off abruptly at the refined-window boundary. */
function refinedDetailBlend(windows: RefinedWindow[], lon: number, lat: number): number {
  const FEATHER_KM = 1.5
  let best = 0
  for (const window of windows) {
    const offset = lonLatToKm({ lon, lat }, window)
    const edgeKm = Math.min(window.extentKmX / 2 - Math.abs(offset.x), window.extentKmY / 2 - Math.abs(offset.y))
    if (edgeKm < 0) continue
    const w = window.nativeWeight?.(lat, lon) ?? smoothstepRange(0, FEATHER_KM, edgeKm)
    if (w > best) best = w
    if (best >= 1) break
  }
  return best
}

const terrainGradScratch = new Float64Array(3)

/** Terrain slope (dimensionless dh/dEast, dh/dNorth) at a point from the
 *  refined window (or the truth field at source-pixel scale), crossfaded over
 *  the refinement feather band. The cubic sample matches the vertex heights
 *  and the mip follows the vertex footprint, so normals are smooth across DEM
 *  cells and do not alias on coarse terrain tiles. */
function terrainGradientAt(
  windows: RefinedWindow[], lonDeg: number, latDeg: number, cosLat: number,
  footprintKm: number, out: Float64Array,
): void {
  const blend = windows.length ? refinedDetailBlend(windows, lonDeg, latDeg) : 0
  let rE = 0, rN = 0, hasRefined = false
  if (blend > 0.001) {
    for (const window of windows) {
      if (windowAtGradient(window, lonDeg, latDeg, footprintKm, cosLat, terrainGradScratch)) {
        rE = terrainGradScratch[1] / 1000
        rN = terrainGradScratch[2] / 1000
        hasRefined = true
        break
      }
    }
  }
  const rb = hasRefined ? blend : 0
  let cE = 0, cN = 0
  if (rb < 0.999) {
    const dKm = Math.max(sourcePixelKm, 0.1)
    const dLatDeg = dKm / KM_PER_DEG_LAT
    const dLonDeg = dKm / (KM_PER_DEG_LON * Math.max(0.05, cosLat))
    const hE = smoothHeight(lonDeg + dLonDeg, latDeg, dKm)
    const hW = smoothHeight(lonDeg - dLonDeg, latDeg, dKm)
    const hN = smoothHeight(lonDeg, latDeg + dLatDeg, dKm)
    const hS = smoothHeight(lonDeg, latDeg - dLatDeg, dKm)
    const twoDm = 2 * dKm * 1000
    cE = (hE - hW) / twoDm
    cN = (hN - hS) / twoDm
  }
  out[0] = cE * (1 - rb) + rE * rb
  out[1] = cN * (1 - rb) + rN * rb
}

function refinedAt(windows: RefinedWindow[], lon: number, lat: number, footprintKm = 0, cubic = false): number {
  let total = 0
  let remaining = 1
  for (const window of windows) {
    const h = windowAt(window, lon, lat, footprintKm, cubic)
    if (!Number.isFinite(h)) continue
    const weight = window.nativeWeight?.(lat, lon) ?? 1
    if (weight === 1) return total + remaining * h
    total += remaining * weight * h
    remaining *= 1 - weight
  }
  return remaining === 1 ? NaN : total + remaining * smoothHeight(lon, lat, footprintKm)
}

// The same sea-level datum and cubic refinement apply to mesh vertices,
// walking and building bases, including static worlds without repository tiles.
function surfaceHeight(raw: number, lon: number, lat: number, footprintKm: number) {
  const h = Number.isFinite(raw) ? raw : smoothHeight(lon, lat, footprintKm)
  return Number.isFinite(h) ? Math.max(0, h - seaLevelM) : 0
}

/** Terrain heights: row 0 = north, col 0 = west, edges inclusive (Cesium's
 *  heightmap convention). Ocean is clamped to sea level so the sea reads flat. */
async function heights(job: TileMessage): Promise<Float32Array> {
  const started = performance.now()
  const cacheKey = `${heightTileVersion}|${job.x},${job.y},${job.level},${job.width}x${job.height}|${job.noRefine ? 'c' : 'r'}`
  const cached = cacheGet(heightTileCache, cacheKey)
  if (cached) {
    stats.terrainTiles++
    stats.terrainMs += performance.now() - started
    return cached.slice()
  }
  const refined = job.noRefine ? [] : await refinedWindows(job, job.waitRefine === true)
  const out = new Float32Array(job.width * job.height)
  const dLat = (job.north - job.south) / (job.height - 1)
  const dLon = (job.east - job.west) / (job.width - 1)
  const footprintKm = tileSpanKm(job) / Math.max(1, job.width - 1)
  let refinedSamples = 0
  for (let j = 0; j < job.height; j++) {
    const lat = (job.north - j * dLat) * 180 / Math.PI
    for (let i = 0; i < job.width; i++) {
      const lon = (job.west + i * dLon) * 180 / Math.PI
      // Cubic sampling keeps the derived vertex normals C1-smooth instead of
      // showing the DEM cell grid as flat facets at close range.
      const raw = refined.length ? refinedAt(refined, lon, lat, footprintKm, true) : NaN
      if (Number.isFinite(raw)) refinedSamples++
      out[j * job.width + i] = surfaceHeight(raw, lon, lat, footprintKm)
    }
  }
  cachePut(heightTileCache, cacheKey, out.slice(), HEIGHT_TILE_CACHE_MAX)
  stats.terrainTiles++
  stats.terrainMs += performance.now() - started
  if (refinedSamples > 0) stats.refinedTiles++
  return out
}

/** Imagery tile: one composer pass per pixel, with the refined surface (where the
 *  repository covers it) driving both land/sea and relief colour, so a carved sea
 *  never keeps the truth's land colour and vice versa. A viewer-side hillshade
 *  (the composer core deliberately excludes relief shading) gives the land form
 *  under the engine's always-daylight lighting. */
async function imagery(job: TileMessage): Promise<Uint8Array> {
  const started = performance.now()
  const cacheKey = `${imageryTileVersion}|${job.x},${job.y},${job.level},${job.width}x${job.height}`
  const cached = cacheGet(imageryTileCache, cacheKey)
  if (cached) {
    stats.imageryTiles++
    stats.imageryMs += performance.now() - started
    return cached.slice()
  }
  const refined = await refinedWindows(job, job.waitRefine === true)
  const w = job.width
  const h = job.height
  const n = w * h
  const input = {
    width: w, height: h,
    finalM: new Float32Array(n),
    baseM: new Float32Array(n),
    landMask: new Uint8Array(n),
    lake: new Uint8Array(n),
    iceM: new Float32Array(n),
    biomeRgb: new Float32Array(n * 3),
    seaLevelM,
    iceBlend: 0.9,
  }
  const dLat = (job.north - job.south) / h
  const dLon = (job.east - job.west) / w
  const channel = cells!
  const slope = new Float32Array(n)
  const grain = new Float32Array(n)
  const canopy = new Float32Array(n)
  const crown = new Float32Array(n)
  const crownCoarse = new Float32Array(n)
  const snow = new Float32Array(n)
  const debris = new Float32Array(n)
  const footprint = tileSpanKm(job) / job.width
  const crownFade = Math.min(1, 0.016 / Math.max(1e-6, footprint * 4))
  const crownCoarseFade = Math.min(1, 0.055 / Math.max(1e-6, footprint * 4))
  const snowBroadFade = Math.min(1, 2.4 / Math.max(1e-6, footprint * 4))
  const snowFineFade = Math.min(1, 0.42 / Math.max(1e-6, footprint * 4))
  const debrisFade = Math.min(1, 0.42 / Math.max(1e-6, footprint * 4))
  const field = truth ?? exchange
  // Terrain ambient occlusion: concavity of the surface at two world-space
  // radii, sampled on a coarse tile grid and bilinearly lifted per pixel. It
  // darkens valleys and cliff feet independently of the sun direction; the
  // directional term now comes from the terrain mesh's vertex normals lit by
  // real sky light, so no fixed-direction hillshade is baked into albedo.
  const AO_N = 33
  const aoFade = Math.max(0, Math.min(1, (1.6 - footprint) / 1.0))
  let aoGrid: Float32Array | null = null
  let aoWestDeg = 0, aoEastDeg = 0, aoSouthDeg = 0, aoNorthDeg = 0
  if (aoFade > 0.01 && field) {
    aoWestDeg = job.west * 180 / Math.PI
    aoEastDeg = job.east * 180 / Math.PI
    aoSouthDeg = job.south * 180 / Math.PI
    aoNorthDeg = job.north * 180 / Math.PI
    const sampleSurface = (lonDeg: number, latDeg: number): number => {
      if (refined.length) {
        const rh = refinedAt(refined, lonDeg, latDeg, footprint)
        if (Number.isFinite(rh)) return Math.max(rh, seaLevelM) - seaLevelM
      }
      const box = Math.max(footprint, sourcePixelKm)
      const dLonBox = box / 4 / (KM_PER_DEG_LON * Math.max(0.05, Math.cos(latDeg * Math.PI / 180)))
      const dLatBox = box / 4 / KM_PER_DEG_LAT
      const g = (field.at(lonDeg - dLonBox, latDeg - dLatBox) + field.at(lonDeg + dLonBox, latDeg - dLatBox)
        + field.at(lonDeg - dLonBox, latDeg + dLatBox) + field.at(lonDeg + dLonBox, latDeg + dLatBox)) / 4
      return Math.max(g, seaLevelM) - seaLevelM
    }
    aoGrid = new Float32Array(AO_N * AO_N)
    for (let gy = 0; gy < AO_N; gy++) {
      const lat = aoNorthDeg + (aoSouthDeg - aoNorthDeg) * (gy / (AO_N - 1))
      const cosLat = Math.max(0.05, Math.cos(lat * Math.PI / 180))
      for (let gx = 0; gx < AO_N; gx++) {
        const lon = aoWestDeg + (aoEastDeg - aoWestDeg) * (gx / (AO_N - 1))
        const h0 = sampleSurface(lon, lat)
        if (h0 <= 0.5) { aoGrid[gy * AO_N + gx] = 1; continue }
        let occ = 0
        for (let ring = 0; ring < 2; ring++) {
          const rKm = ring === 0 ? 0.24 : 0.95
          const weight = ring === 0 ? 0.55 : 0.45
          const dLat = rKm / KM_PER_DEG_LAT
          const dLon = rKm / (KM_PER_DEG_LON * cosLat)
          let sum = 0
          for (let dir = 0; dir < 8; dir++) {
            const a = dir * Math.PI / 4
            sum += sampleSurface(lon + Math.cos(a) * dLon, lat + Math.sin(a) * dLat)
          }
          const diff = sum / 8 - h0
          if (diff > 0) occ += weight * diff / (rKm * 1000)
        }
        aoGrid[gy * AO_N + gx] = 1 - Math.min(0.42, occ * 1.15) * aoFade
      }
    }
  }
  // Fine material grain wavelength scales with tile footprint so it is visible
  // but not sub-pixel at every zoom (multi-octave in fbm2).
  // Fixed world-space grain wavelength keeps adjacent tiles continuous; the
  // amplitude fades on coarse tiles (footprint approaching the wavelength) so
  // sub-pixel noise does not alias, instead of scaling wavelength per tile.
  const grainWaveKm = 0.8
  const grainFade = Math.min(1, grainWaveKm / (footprint * 4))
  const lonCol = new Float64Array(w)
  for (let i = 0; i < w; i++) lonCol[i] = (job.west + (i + 0.5) * dLon) * 180 / Math.PI
  const cellX = lonCol.map(cellMapX)
  const grad = new Float64Array(3)
  const box = Math.max(footprint, sourcePixelKm)
  const dLatBox = box / 4 / KM_PER_DEG_LAT
  const dLonScale = box / 4 / KM_PER_DEG_LON
  const westDeg = job.west * 180 / Math.PI
  const eastDeg = job.east * 180 / Math.PI
  const northDeg = job.north * 180 / Math.PI
  const southDeg = job.south * 180 / Math.PI
  // Coarse per-tile surface/slope grid for pixels outside refinement coverage:
  // four truth-field samples per pixel made unrefined imagery expensive; one
  // 33x33 grid (area-mean heights + gradient) bilinearly lifted is enough for
  // the coarse fallback and matches the AO grid scale.
  let fieldSurf: Float32Array | null = null
  let fieldSlope: Float32Array | null = null
  let fieldU: Float64Array | null = null
  if (field) {
    fieldSurf = new Float32Array(AO_N * AO_N)
    fieldSlope = new Float32Array(AO_N * AO_N)
    for (let gy = 0; gy < AO_N; gy++) {
      const lat = northDeg + (southDeg - northDeg) * (gy / (AO_N - 1))
      const cosLat = Math.max(0.05, Math.cos(lat * Math.PI / 180))
      const dLonBoxG = dLonScale / cosLat
      for (let gx = 0; gx < AO_N; gx++) {
        const lon = westDeg + (eastDeg - westDeg) * (gx / (AO_N - 1))
        const s00 = field.at(lon - dLonBoxG, lat - dLatBox)
        const s10 = field.at(lon + dLonBoxG, lat - dLatBox)
        const s01 = field.at(lon - dLonBoxG, lat + dLatBox)
        const s11 = field.at(lon + dLonBoxG, lat + dLatBox)
        const idx = gy * AO_N + gx
        fieldSurf[idx] = (s00 + s10 + s01 + s11) / 4
        const gxM = ((s10 + s11) - (s00 + s01)) / (2 * box)
        const gyM = ((s01 + s11) - (s00 + s10)) / (2 * box)
        fieldSlope[idx] = Math.hypot(gxM, gyM) / 1000
      }
    }
    fieldU = new Float64Array(w)
    for (let i = 0; i < w; i++) {
      fieldU[i] = Math.max(0, Math.min(AO_N - 1, (lonCol[i] - westDeg) / (eastDeg - westDeg) * (AO_N - 1)))
    }
  }
  for (let j = 0; j < h; j++) {
    const lat = (job.north - (j + 0.5) * dLat) * 180 / Math.PI
    const latRad = lat * Math.PI / 180
    const cosLat = Math.max(0.05, Math.cos(latRad))
    const latKm = lat * KM_PER_DEG_LAT
    const lonKmScale = KM_PER_DEG_LON * cosLat
    const my = cellMapY(lat)
    const mapRow = Math.round(my)
    const fv = fieldSurf
      ? Math.max(0, Math.min(AO_N - 1, (northDeg - lat) / (northDeg - southDeg) * (AO_N - 1)))
      : 0
    for (let i = 0; i < w; i++) {
      const lon = lonCol[i]
      const k = j * w + i
      let refinedH = NaN
      if (refined.length) {
        for (const window of refined) {
          if (windowAtGradient(window, lon, lat, footprint, cosLat, grad)) {
            refinedH = window.nativeWeight ? refinedAt(refined, lon, lat, footprint, true) : grad[0]
            slope[k] = Math.hypot(grad[1], grad[2]) / 1000
            break
          }
        }
      }
      let surface = refinedH
      if (!Number.isFinite(refinedH)) {
        if (fieldSurf && fieldSlope && fieldU) {
          const fu = fieldU[i]
          const u0 = Math.floor(fu), v0 = Math.floor(fv)
          const u1 = Math.min(AO_N - 1, u0 + 1), v1 = Math.min(AO_N - 1, v0 + 1)
          const tu = fu - u0, tv = fv - v0
          const s00 = fieldSurf[v0 * AO_N + u0], s10 = fieldSurf[v0 * AO_N + u1]
          const s01 = fieldSurf[v1 * AO_N + u0], s11 = fieldSurf[v1 * AO_N + u1]
          surface = (s00 * (1 - tu) + s10 * tu) * (1 - tv) + (s01 * (1 - tu) + s11 * tu) * tv
          const sl00 = fieldSlope[v0 * AO_N + u0], sl10 = fieldSlope[v0 * AO_N + u1]
          const sl01 = fieldSlope[v1 * AO_N + u0], sl11 = fieldSlope[v1 * AO_N + u1]
          slope[k] = (sl00 * (1 - tu) + sl10 * tu) * (1 - tv) + (sl01 * (1 - tu) + sl11 * tu) * tv
        } else {
          surface = 0
          slope[k] = 0
        }
      }
      grain[k] = grainFade > 0.01
        ? fbm2(lon * lonKmScale / grainWaveKm, latKm / grainWaveKm)
        : 0
      // One surface for geometry and colour: truth, or the refinement window where
      // it covers, so the painted coastline is exactly the rendered coastline.
      const land = surface > seaLevelM
      input.finalM[k] = surface
      input.baseM[k] = surface
      input.landMask[k] = land ? 1 : 0
      // The composer tests the Float32 height, while detail shading uses
      // the original sample. Respect both tests along the shoreline.
      const mx = cellX[i]
      if (input.baseM[k] > seaLevelM) {
        const rgb = landColorAt(mx, my)
        input.biomeRgb[k * 3] = rgb[0]
        input.biomeRgb[k * 3 + 1] = rgb[1]
        input.biomeRgb[k * 3 + 2] = rgb[2]
      }
      if (!land) continue
      debris[k] = debrisFade > 0.01
        ? fbm2(lon * lonKmScale / 0.42 + 7.3, latKm / 0.42 - 11.7) * debrisFade
        : 0
      let cover = 0
      let crownN = 0
      let crownCoarseN = 0
      const baseDensity = forestBaseAt(mx, my)
      if (baseDensity > 0.005) {
        cover = Math.max(0, Math.min(1, baseDensity * forestPatchKm(lon * lonKmScale, latKm)))
        if (cover > 0.01) {
          if (crownFade > 0.01) {
            crownN = fbm2(lon * lonKmScale / 0.016 + 3.1, latKm / 0.016 - 8.4)
          }
          if (crownCoarseFade > 0.01) {
            crownCoarseN = valueNoise(lon * lonKmScale / 0.055 + 41.3, latKm / 0.055 - 27.7)
          }
        }
      }
      const mapCol = Math.round(mx)
      const ci = byId.get(cellIdMap![mapRow * cellMapWidth + mapCol])
      if (ci !== undefined && channel.elevation[ci] > seaLevelM) {
        input.lake[k] = channel.lake[ci]
        input.iceM[k] = channel.ice[ci]
      }
      canopy[k] = cover
      crown[k] = crownN
      crownCoarse[k] = crownCoarseN
      // Snowline from climate (temperature at sea level minus the lapse rate to
      // the pixel's actual/refined elevation, plus world-space noise), gated by
      // precipitation and suppressed on steep slopes that shed snow.
      snow[k] = snowCoverAt(lon, lat, surface, slope[k], snowBroadFade, snowFineFade, mx, my)
    }
  }
  const rgba = composeSurface(input)
  const smooth = (u: number): number => { const v = Math.max(0, Math.min(1, u)); return v * v * (3 - 2 * v) }
  const ROCK_R = 0.45, ROCK_G = 0.42, ROCK_B = 0.38
  const SAND_R = 0.78, SAND_G = 0.72, SAND_B = 0.55
  const SOIL_R = 0.36, SOIL_G = 0.30, SOIL_B = 0.23
  const STONE_R = 0.40, STONE_G = 0.38, STONE_B = 0.35
  for (let k = 0; k < n; k++) {
    const o = k * 4
    let r = rgba[o] / 255
    let g = rgba[o + 1] / 255
    let b = rgba[o + 2] / 255
    const grainV = grain[k] * grainFade
    if (input.landMask[k]) {
      // Grain: subtle albedo mottling so large flat fields are not pure colour.
      const mott = 1 + grainV * 0.06
      r *= mott; g *= mott; b *= mott
      // Rock on steep slopes, with grain variation in its tone.
      const sl = slope[k]
      const rockMix = 0.75 * smooth((sl - 0.42) / 0.40)
      if (rockMix > 0.001) {
        const tone = 1 + grainV * 0.12
        r = r * (1 - rockMix) + Math.max(0, Math.min(1, ROCK_R * tone)) * rockMix
        g = g * (1 - rockMix) + Math.max(0, Math.min(1, ROCK_G * tone)) * rockMix
        b = b * (1 - rockMix) + Math.max(0, Math.min(1, ROCK_B * tone)) * rockMix
      }
      // Coastal band: sandy low shore and a wet darker line at the waterline.
      const above = input.finalM[k] - seaLevelM
      let sandMix = 0
      if (above < 8 && sl < 0.45) {
        sandMix = 0.5 * (1 - above / 8) * (1 - rockMix)
        r = r * (1 - sandMix) + SAND_R * (1 + grainV * 0.05) * sandMix
        g = g * (1 - sandMix) + SAND_G * (1 + grainV * 0.05) * sandMix
        b = b * (1 - sandMix) + SAND_B * (1 + grainV * 0.05) * sandMix
      }
      // Soil and debris layer: bare-soil patches on gentle low-canopy ground
      // plus talus/scree on moderate slopes below the rock threshold. Driven by
      // a 0.42 km world-space patch noise so it joins across tiles and fades on
      // coarse tiles where the wavelength is sub-pixel.
      {
        const debrisN = debris[k]
        const patch = 0.55 + 0.45 * smooth((debrisN + 0.35) / 0.7)
        const talus = smooth((sl - 0.16) / 0.34)
        const soilMix = Math.max(0, Math.min(0.45,
          (0.10 * patch + 0.32 * talus * patch)
          * (1 - rockMix * 0.9) * (1 - sandMix * 0.8) * (1 - canopy[k] * 0.75)))
        if (soilMix > 0.003) {
          const stone = smooth((sl - 0.28) / 0.30)
          const tone = 1 + grainV * 0.12 + debrisN * 0.08
          const sr = Math.min(1, (SOIL_R * (1 - stone) + STONE_R * stone) * tone)
          const sg = Math.min(1, (SOIL_G * (1 - stone) + STONE_G * stone) * tone)
          const sb = Math.min(1, (SOIL_B * (1 - stone) + STONE_B * stone) * tone)
          r = r * (1 - soilMix) + sr * soilMix
          g = g * (1 - soilMix) + sg * soilMix
          b = b * (1 - soilMix) + sb * soilMix
        }
      }
      // Wet shore: a darker, slightly cooler band up to ~2.2 m above the
      // waterline with grain breakup so the coast is not a uniform stripe.
      if (above < 2.2) {
        const wetT = 1 - above / 2.2
        const wet = 1 - 0.22 * wetT * (0.85 + 0.15 * grainV)
        r *= wet * (1 - 0.02 * wetT)
        g *= wet * (1 - 0.01 * wetT)
        b *= wet
      }
      // Far forest canopy: the same forest density field that plants trees
      // darkens and greens the ground beneath them, with a crown mottling that
      // fades out as the tile footprint outgrows the 16 m crowns. This carries
      // forest continuity to the horizon where individual trees are sub-pixel.
      const cover = canopy[k]
      if (cover > 0.01) {
        const mix = cover * (1 - rockMix * 0.45) * (1 - sandMix * 0.5)
        if (mix > 0.005) {
          const cr = crown[k] * crownFade
          const cc = crownCoarse[k] * crownCoarseFade
          const shade = 1 - 0.24 * mix + (cr * 0.12 + cc * 0.10) * mix
          r *= shade; g *= shade; b *= shade
          const blend = 0.38 * mix
          r = r * (1 - blend) + 0.13 * blend
          g = g * (1 - blend) + 0.24 * blend
          b = b * (1 - blend) + 0.09 * blend
        }
      }
      // Snow cover over rock, sand and far canopy; AO below still shades it.
      const snowMix = snow[k]
      if (snowMix > 0.004) {
        const tone = 1 + grainV * 0.03
        const sr = Math.min(1, 0.92 * tone)
        const sg = Math.min(1, 0.94 * tone)
        const sb = Math.min(1, 0.97 * tone)
        r = r * (1 - snowMix) + sr * snowMix
        g = g * (1 - snowMix) + sg * snowMix
        b = b * (1 - snowMix) + sb * snowMix
      }
      if (aoGrid) {
        const pi = k % w
        const pj = (k / w) | 0
        const lonDeg = (job.west + (pi + 0.5) * dLon) * 180 / Math.PI
        const latDeg = (job.north - (pj + 0.5) * dLat) * 180 / Math.PI
        const au = Math.max(0, Math.min(AO_N - 1, (lonDeg - aoWestDeg) / (aoEastDeg - aoWestDeg) * (AO_N - 1)))
        const av = Math.max(0, Math.min(AO_N - 1, (aoNorthDeg - latDeg) / (aoNorthDeg - aoSouthDeg) * (AO_N - 1)))
        const u0 = Math.floor(au), v0 = Math.floor(av)
        const u1 = Math.min(AO_N - 1, u0 + 1), v1 = Math.min(AO_N - 1, v0 + 1)
        const tu = au - u0, tv = av - v0
        const a00 = aoGrid[v0 * AO_N + u0], a10 = aoGrid[v0 * AO_N + u1]
        const a01 = aoGrid[v1 * AO_N + u0], a11 = aoGrid[v1 * AO_N + u1]
        const ao = (a00 * (1 - tu) + a10 * tu) * (1 - tv) + (a01 * (1 - tu) + a11 * tu) * tv
        r *= ao; g *= ao; b *= ao
      }
    } else {
      // Water: gentle surface grain plus a pale turquoise shoal and thin foam at the
      // shoreline. Lakes are left to the composer's lake colour.
      const depth = Math.max(seaLevelM - input.finalM[k], 0)
      const wave = 1 + grainV * 0.045
      r *= wave; g *= wave; b *= wave
      if (!input.lake[k]) {
        if (depth < 10) {
          const shoal = 0.35 * (1 - depth / 10)
          r = r * (1 - shoal) + 0.30 * shoal
          g = g * (1 - shoal) + 0.62 * shoal
          b = b * (1 - shoal) + 0.66 * shoal
        }
        if (depth < 1.1) {
          const foam = 0.55 * (1 - depth / 1.1)
          r = r * (1 - foam) + 0.84 * foam
          g = g * (1 - foam) + 0.89 * foam
          b = b * (1 - foam) + 0.91 * foam
        }
      }
    }
    rgba[o] = Math.max(0, Math.min(255, Math.round(r * 255)))
    rgba[o + 1] = Math.max(0, Math.min(255, Math.round(g * 255)))
    rgba[o + 2] = Math.max(0, Math.min(255, Math.round(b * 255)))
  }
  cachePut(imageryTileCache, cacheKey, rgba.slice(), IMAGERY_TILE_CACHE_MAX)
  stats.imageryTiles++
  stats.imageryMs += performance.now() - started
  return rgba
}

/** Terrain mesh payload for Cesium's QuantizedMeshTerrainData. The height
 *  grid is encoded as quantized vertices (u, v, height in 16-bit), a regular
 *  triangulation, and ECEF oct-encoded per-vertex normals computed from the
 *  height gradient (plus procedural micro-relief in unrefined near ground).
 *  Cesium's vertex-lighting path then shades the terrain with the real sun
 *  direction instead of a fixed baked hillshade. Packed layout (little-endian):
 *  80-byte header (minH f64, maxH f64, bs center xyz f64, bs radius f64,
 *  horizon xyz f64, vertexCount u32, indexCount u32), then Uint16 xyz of
 *  quantized vertices, Uint16 indices, Uint8 normal pairs. */
function detailField(xKm: number, yKm: number, wlKm: number, ampM: number, ox: number, oy: number): number {
  return fbm2(xKm / wlKm + ox, yKm / wlKm + oy) * ampM
}

async function terrainMesh(job: TileMessage): Promise<ArrayBuffer> {
  const started = performance.now()
  const cacheKey = `${heightTileVersion}|${job.x},${job.y},${job.level},${job.width}x${job.height}`
  const cached = cacheGet(meshTileCache, cacheKey)
  if (cached) {
    stats.terrainMs += performance.now() - started
    return cached.slice(0)
  }
  const grid = await heights(job)
  const refined = await refinedWindows(job)
  const field = truth ?? exchange
  const cols = job.width
  const rows = job.height
  const n = cols * rows
  let minH = Infinity
  let maxH = -Infinity
  for (let k = 0; k < n; k++) {
    const h = grid[k]
    if (h < minH) minH = h
    if (h > maxH) maxH = h
  }
  if (!(maxH >= minH)) { minH = 0; maxH = 0 }
  const range = maxH - minH
  const R = radiusKm * 1000
  const dLonStep = (job.east - job.west) / (cols - 1)
  const dLatStep = (job.north - job.south) / (rows - 1)
  const footprintKm = tileSpanKm(job) / Math.max(1, cols - 1)

  const rowLatDeg = new Float64Array(rows)
  const rowSinLat = new Float64Array(rows)
  const rowCosLat = new Float64Array(rows)
  const rowCosLonMetric = new Float64Array(rows)
  for (let j = 0; j < rows; j++) {
    const latRad = job.north - j * dLatStep
    rowLatDeg[j] = latRad * 180 / Math.PI
    rowSinLat[j] = Math.sin(latRad)
    rowCosLat[j] = Math.cos(latRad)
    rowCosLonMetric[j] = Math.max(0.05, Math.cos(latRad))
  }
  const colLonDeg = new Float64Array(cols)
  const colSinLon = new Float64Array(cols)
  const colCosLon = new Float64Array(cols)
  for (let i = 0; i < cols; i++) {
    const lonRad = job.west + i * dLonStep
    colLonDeg[i] = lonRad * 180 / Math.PI
    colSinLon[i] = Math.sin(lonRad)
    colCosLon[i] = Math.cos(lonRad)
  }

  const qv = new Uint16Array(3 * n)
  const normals = new Uint8Array(2 * n)
  const positions = new Float64Array(3 * n)
  const waterMask = new Uint8Array(n)
  // Procedural micro-relief for unrefined ground (normals only, heights are
  // not moved): two world-space noise octaves, faded out as the vertex spacing
  // can no longer resolve them, and skipped where refinement covers the surface.
  // Smoothstep fade as the vertex spacing outgrows an octave's wavelength, so
  // procedural normal detail eases out across zoom levels instead of stepping.
  const fadeFor = (wl: number) => {
    const t = Math.max(0, Math.min(1, (wl * 0.75 - footprintKm) / (wl * 0.375)))
    return t * t * (3 - 2 * t)
  }
  const octaves = [
    { wl: 1.8, amp: 50, ox: 4.1, oy: -7.3, fade: fadeFor(1.8) },
    { wl: 0.55, amp: 20, ox: -11.2, oy: 29.4, fade: fadeFor(0.55) },
    { wl: 0.16, amp: 8, ox: 17.9, oy: -3.6, fade: fadeFor(0.16) },
  ]
  const detailActive = octaves.some(o => o.fade > 0.001)
  const deltaKm = 0.02
  const twoDeltaM = deltaKm * 2000
  const signNotZero = (v: number) => (v < 0 ? -1 : 1)

  let minX = Infinity, minY = Infinity, minZ = Infinity
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity
  for (let j = 0; j < rows; j++) {
    const latDeg = rowLatDeg[j]
    const sinLat = rowSinLat[j]
    const cosLat = rowCosLat[j]
    const cosMetric = rowCosLonMetric[j]
    const latKm = latDeg * KM_PER_DEG_LAT
    const v = Math.round((1 - j / (rows - 1)) * 32767)
    for (let i = 0; i < cols; i++) {
      const k = j * cols + i
      const idx = k * 3
      const u = Math.round(i / (cols - 1) * 32767)
      const h = grid[k]
      qv[k] = u
      qv[n + k] = v
      qv[2 * n + k] = range > 0 ? Math.round((h - minH) / range * 32767) : 0
      // Water mask for Cesium's reflective water: ocean vertices are clamped to
      // sea level in `grid`, so re-evaluate only those candidates for their real
      // depth and feather the mask over the first 2.5 m of shallow water; lake
      // cells above sea level are marked at full strength for lake highlights.
      if (h <= 0.001) {
        let raw = NaN
        if (refined.length) raw = refinedAt(refined, colLonDeg[i], latDeg, footprintKm, true)
        if (!Number.isFinite(raw) && field) raw = smoothHeight(colLonDeg[i], latDeg, footprintKm)
        const depth = seaLevelM - raw
        if (Number.isFinite(depth) && depth > 0) {
          waterMask[k] = Math.round(255 * Math.min(1, depth / 2.5))
        }
      } else if (h > 2 && isLakeAtDeg(colLonDeg[i], latDeg)) {
        waterMask[k] = 255
      }

      const lonDeg = colLonDeg[i]
      const refineBlend = refined.length
        ? refinedDetailBlend(refined, lonDeg, latDeg) : 0
      let dE = 0
      let dN = 0
      if (h > 0.001) {
        terrainGradientAt(refined, lonDeg, latDeg, cosMetric, footprintKm, terrainGradScratch)
        dE = terrainGradScratch[0]
        dN = terrainGradScratch[1]
      }
      if (h > 2 && detailActive) {
        const xKm = lonDeg * KM_PER_DEG_LON * cosMetric
        const yKm = latKm
        const landBoost = Math.min(1, h / 10)
        for (const oct of octaves) {
          if (oct.fade <= 0.001) continue
          // Coarse detail fills unrefined ground only; the finest octave is
          // below both refinement tiers' resolution and stays everywhere.
          // Near refinement edges the coarse octaves crossfade out over 1.5 km.
          const coverage = oct.wl > 0.3 ? 1 - refineBlend : 1
          if (coverage <= 0.001) continue
          const e = (detailField(xKm + deltaKm, yKm, oct.wl, oct.amp, oct.ox, oct.oy)
            - detailField(xKm - deltaKm, yKm, oct.wl, oct.amp, oct.ox, oct.oy)) / twoDeltaM
          const n0 = (detailField(xKm, yKm + deltaKm, oct.wl, oct.amp, oct.ox, oct.oy)
            - detailField(xKm, yKm - deltaKm, oct.wl, oct.amp, oct.ox, oct.oy)) / twoDeltaM
          const amp = oct.fade * coverage * landBoost
          dE += e * amp
          dN += n0 * amp
        }
      }

      // Local ENU normal (-dh/dE, -dh/dN, 1) rotated into ECEF.
      const invLen = 1 / Math.hypot(dE, dN, 1)
      const nE = -dE * invLen
      const nN = -dN * invLen
      const nU = invLen
      const sinLon = colSinLon[i]
      const cosLon = colCosLon[i]
      const nx = nE * -sinLon + nN * (-sinLat * cosLon) + nU * cosLat * cosLon
      const ny = nE * cosLon + nN * (-sinLat * sinLon) + nU * cosLat * sinLon
      const nz = nN * cosLat + nU * sinLat
      const nInv = 1 / Math.max(1e-9, Math.hypot(nx, ny, nz))
      const ex = nx * nInv, ey = ny * nInv, ez = nz * nInv
      const invS = 1 / (Math.abs(ex) + Math.abs(ey) + Math.abs(ez))
      let px = ex * invS
      let py = ey * invS
      if (ez < 0) {
        const ox = px
        px = (1 - Math.abs(py)) * signNotZero(ox)
        py = (1 - Math.abs(ox)) * signNotZero(py)
      }
      normals[2 * k] = Math.round((Math.max(-1, Math.min(1, px)) * 0.5 + 0.5) * 255)
      normals[2 * k + 1] = Math.round((Math.max(-1, Math.min(1, py)) * 0.5 + 0.5) * 255)

      const r = R + h
      const x = r * cosLat * cosLon
      const y = r * cosLat * sinLon
      const z = r * sinLat
      positions[idx] = x
      positions[idx + 1] = y
      positions[idx + 2] = z
      if (x < minX) minX = x
      if (x > maxX) maxX = x
      if (y < minY) minY = y
      if (y > maxY) maxY = y
      if (z < minZ) minZ = z
      if (z > maxZ) maxZ = z
    }
  }

  // Triangles counter-clockwise in u/v (row 0 = north, v = 1 - row/(rows-1)).
  const indexCount = (cols - 1) * (rows - 1) * 6
  const indices = new Uint16Array(indexCount)
  let ip = 0
  for (let j = 0; j < rows - 1; j++) {
    for (let i = 0; i < cols - 1; i++) {
      const nw = j * cols + i
      const ne = nw + 1
      const sw = nw + cols
      const se = sw + 1
      indices[ip++] = sw
      indices[ip++] = se
      indices[ip++] = ne
      indices[ip++] = sw
      indices[ip++] = ne
      indices[ip++] = nw
    }
  }

  const cx = (minX + maxX) / 2
  const cy = (minY + maxY) / 2
  const cz = (minZ + maxZ) / 2
  let radiusSq = 0
  for (let k = 0; k < n; k++) {
    const dx = positions[k * 3] - cx
    const dy = positions[k * 3 + 1] - cy
    const dz = positions[k * 3 + 2] - cz
    const d2 = dx * dx + dy * dy + dz * dz
    if (d2 > radiusSq) radiusSq = d2
  }

  // Horizon occlusion point in ellipsoid-scaled space (sphere: radii = R).
  const cLonRad = (job.west + job.east) / 2
  const cLatRad = (job.south + job.north) / 2
  const cdx = Math.cos(cLatRad) * Math.cos(cLonRad)
  const cdy = Math.cos(cLatRad) * Math.sin(cLonRad)
  const cdz = Math.sin(cLatRad)
  let horizonMag = 0
  let horizonValid = true
  for (let k = 0; k < n; k++) {
    const h = grid[k]
    const mag = (R + h) / R
    const ux = positions[k * 3] / (R + h)
    const uy = positions[k * 3 + 1] / (R + h)
    const uz = positions[k * 3 + 2] / (R + h)
    const cosAlpha = ux * cdx + uy * cdy + uz * cdz
    const sinAlpha = Math.sqrt(Math.max(0, 1 - cosAlpha * cosAlpha))
    const cosBeta = 1 / mag
    const sinBeta = Math.sqrt(Math.max(0, mag * mag - 1)) * cosBeta
    const denom = cosAlpha * cosBeta - sinAlpha * sinBeta
    if (!(denom > 1e-9)) { horizonValid = false; break }
    const cand = 1 / denom
    if (cand > horizonMag) horizonMag = cand
  }
  if (!horizonValid) horizonMag = 1e6

  let anyWater = false
  let allWater = true
  for (let k = 0; k < n; k++) {
    if (waterMask[k] > 0) anyWater = true
    // Only fully reflective water can use Cesium's single-byte shortcut.
    if (waterMask[k] !== 255) allWater = false
  }
  const maskBytes = !anyWater ? new Uint8Array([0])
    : allWater ? new Uint8Array([1]) : waterMask
  const totalBytes = 80 + n * 6 + indexCount * 2 + n * 2 + maskBytes.length
  const buffer = new ArrayBuffer(totalBytes)
  const view = new DataView(buffer)
  view.setFloat64(0, minH, true)
  view.setFloat64(8, maxH, true)
  view.setFloat64(16, cx, true)
  view.setFloat64(24, cy, true)
  view.setFloat64(32, cz, true)
  view.setFloat64(40, Math.sqrt(radiusSq), true)
  view.setFloat64(48, cdx * horizonMag, true)
  view.setFloat64(56, cdy * horizonMag, true)
  view.setFloat64(64, cdz * horizonMag, true)
  view.setUint32(72, n, true)
  view.setUint32(76, indexCount, true)
  new Uint8Array(buffer, 80, n * 6).set(new Uint8Array(qv.buffer, qv.byteOffset, qv.byteLength))
  new Uint8Array(buffer, 80 + n * 6, indexCount * 2)
    .set(new Uint8Array(indices.buffer, indices.byteOffset, indices.byteLength))
  new Uint8Array(buffer, 80 + n * 6 + indexCount * 2, n * 2).set(normals)
  new Uint8Array(buffer, 80 + n * 6 + indexCount * 2 + n * 2, maskBytes.length).set(maskBytes)
  cachePut(meshTileCache, cacheKey, buffer.slice(0), MESH_TILE_CACHE_MAX)
  stats.terrainMs += performance.now() - started
  return buffer
}

/** The DOM lib types `self` as Window; this is a dedicated worker. */
const postWithTransfer = (message: unknown, transfer: Transferable[]): void => {
  (self as unknown as { postMessage: (m: unknown, t: Transferable[]) => void }).postMessage(message, transfer)
}

function postStats(): void {
  stats.repoAvailable = coverage.length > 0
  stats.truthReady = truth !== null
  self.postMessage({ type: 'stats', stats: { ...stats } })
}

/** World-anchored vegetation cell sizes: 15 m for the main tree disk, 60 m for
 *  far cluster silhouettes. Fixed sizes keep every tree's position, size and
 *  tint identical across rebuilds and layers. */
const VEG_CELL_KM = 0.0075
const VEG_FAR_CELL_KM = 0.06

/** Height and local surface slope (dimensionless tan) under a tree. Refined
 *  windows use their own gradient; unrefined ground samples the truth/
 *  exchange field. The slope drives how far the tree base is embedded into
 *  the ground so a vertical billboard still meets a hillside cleanly. */
const treeGradScratch = new Float64Array(3)
function treeGroundAt(
  refined: RefinedWindow[], lon: number, lat: number, cubic: boolean, cosLat: number,
): { h: number; slope: number; gE: number; gN: number } {
  if (refined.length) {
    for (const window of refined) {
      const h = windowAt(window, lon, lat, 0, cubic)
      if (!Number.isFinite(h)) continue
      let gE = 0, gN = 0
      if (windowAtGradient(window, lon, lat, 0, cosLat, treeGradScratch)) {
        gE = treeGradScratch[1] / 1000
        gN = treeGradScratch[2] / 1000
      }
      const ground = window.nativeWeight ? refinedAt(refined, lon, lat, 0, cubic) : h
      if (Number.isFinite(ground)) return { h: ground, slope: Math.hypot(gE, gN), gE, gN }
    }
  }
  const h = smoothHeight(lon, lat, cubic ? 0.03 : 0.05)
  const field = truth ?? exchange
  let gE = 0, gN = 0
  if (field) {
    const dKm = 0.018
    const dLat = dKm / KM_PER_DEG_LAT
    const dLon = dKm / (KM_PER_DEG_LON * Math.max(0.05, cosLat))
    const hE = field.at(lon + dLon, lat)
    const hW = field.at(lon - dLon, lat)
    const hN = field.at(lon, lat + dLat)
    const hS = field.at(lon, lat - dLat)
    gE = (hE - hW) / (2 * dKm) / 1000
    gN = (hN - hS) / (2 * dKm) / 1000
  }
  return { h, slope: Math.hypot(gE, gN), gE, gN }
}

// Test the actual root, not the buried sprite base or the biome that
// supplied the species. Keep the same 30 cm shoreline margin for all scales.
function dryScatterPoint(h: number, lon: number, lat: number) {
  return h > seaLevelM + 0.3 && !isLakeAtDeg(lon, lat)
}

/** Deterministic tree scatter on world-anchored cell grids.
 *  - Main disk: every cell inside `fullRadiusKm` at full density; beyond it the
 *    acceptance thins as (fullRadius/d)^1.0 up to `midRadiusKm`.
 *  - Far band: a separate 60 m grid of cluster silhouettes from 0.78*midRadius
 *    out to `farRadiusKm`, ramping in to blend with the fading mid ring and
 *    decaying as (0.9*midRadius/d)^1.0 with distance.
 *  Cover reads the shared forest field (biome density x patch noise) used by
 *  the imagery canopy shading, so planted trees and painted canopy agree.
 *  Output 10 floats per tree: lonDeg, latDeg, anchoredHeightM, spriteSizeM, kind,
 *  tint, terrain gE, terrain gN (dimensionless dh/dEast, dh/dNorth), groundH (m),
 *  snowy (0/1: climate snow at the tree point selects the snow-baked sprites);
 *  kinds 0-4 CommonTree_1..5, 5-9 Pine_1..5, 10/11 far cluster cards. */
function vegetationScatter(
  job: Extract<InMessage, { type: 'vegetation' }>, refined: RefinedWindow[] = [],
): Float32Array {
  if (!cells || !cellIdMap || !forestField) return new Float32Array(0)
  const lat = job.lat
  const lon = job.lon
  const cosLat = Math.max(0.05, Math.cos(lat * Math.PI / 180))
  const cellDeg = VEG_CELL_KM / ((KM_PER_DEG_LAT + KM_PER_DEG_LON) / 2)
  const midRadiusKm = Math.max(0.1, job.midRadiusKm ?? 2)
  const fullRadiusKm = Math.max(0.05, job.fullRadiusKm ?? 0.65)
  const farRadiusKm = Math.max(midRadiusKm, job.farRadiusKm ?? 6)
  const all: number[] = []
  const rLat = midRadiusKm / KM_PER_DEG_LAT
  const rLon = midRadiusKm / (KM_PER_DEG_LON * cosLat)
  const i0 = Math.floor((lat - rLat) / cellDeg)
  const i1 = Math.floor((lat + rLat) / cellDeg)
  const j0 = Math.floor((lon - rLon) / cellDeg)
  const j1 = Math.floor((lon + rLon) / cellDeg)
  for (let gi = i0; gi <= i1; gi++) {
    const cLat = (gi + 0.5) * cellDeg
    const cdx = (cLat - lat) * KM_PER_DEG_LAT
    for (let gj = j0; gj <= j1; gj++) {
      const cLon = (gj + 0.5) * cellDeg
      const cdy = (cLon - lon) * KM_PER_DEG_LON * cosLat
      if (cdx * cdx + cdy * cdy > (midRadiusKm + VEG_CELL_KM) * (midRadiusKm + VEG_CELL_KM)) continue
      const jitterLat = 0.15 + 0.7 * (hash2(gi * 7 + 1, gj * 3 + 2) * 0.5 + 0.5)
      const jitterLon = 0.15 + 0.7 * (hash2(gi * 11 + 5, gj * 13 + 7) * 0.5 + 0.5)
      const pLat = clampLat((gi + jitterLat) * cellDeg)
      const pLon = (gj + jitterLon) * cellDeg
      const dx = (pLat - lat) * KM_PER_DEG_LAT
      const dy = (pLon - lon) * KM_PER_DEG_LON * cosLat
      const d2 = dx * dx + dy * dy
      if (d2 > midRadiusKm * midRadiusKm) continue
      const d = Math.sqrt(d2)
      let weight = 1
      if (d > fullRadiusKm) weight = Math.pow(fullRadiusKm / d, 2.0)
      const accept = hash2(gi * 11 + 3, gj * 17 + 5) * 0.5 + 0.5
      if (accept > weight) continue
      const cover = forestCoverAt(pLon, pLat)
      if (cover <= 0 || accept > cover * weight) continue
      const spec = forestSpecAt(pLon, pLat)
      if (!spec || !spec.models.length) continue
      const ground = treeGroundAt(refined, pLon, pLat, true, cosLat)
      if (!dryScatterPoint(ground.h, pLon, pLat)) continue
      const snowy = snowCoverAt(pLon, pLat, ground.h, ground.slope) >= 0.28 ? 1 : 0
      let size = spec.height * (0.68 + (hash2(gi * 13 + 7, gj * 19 + 11) * 0.5 + 0.5) * 0.64)
      // Embed the base into hillsides so the vertical card meets the slope;
      // grow `size` by the same depth so the crown keeps its height.
      const embed = Math.min(size * 0.32, 0.16 + size * 0.24 * Math.min(2.2, ground.slope))
      size += embed
      const height = ground.h - seaLevelM - embed
      const form = hash2(gi * 29 + 11, gj * 31 + 19) * 0.5 + 0.5
      const pick = Math.min(spec.models.length - 1, Math.floor(form * spec.models.length))
      const kind = spec.models[pick]
      const tint = hash2(gi * 23 + 13, gj * 29 + 17)
      all.push(pLon, pLat, height, size, kind, tint, ground.gE, ground.gN, ground.h - seaLevelM, snowy)
    }
  }
  if (farRadiusKm > midRadiusKm) {
    const farDeg = VEG_FAR_CELL_KM / ((KM_PER_DEG_LAT + KM_PER_DEG_LON) / 2)
    const innerKm = midRadiusKm * 0.78
    const fLat = farRadiusKm / KM_PER_DEG_LAT
    const fLon = farRadiusKm / (KM_PER_DEG_LON * cosLat)
    const fi0 = Math.floor((lat - fLat) / farDeg)
    const fi1 = Math.floor((lat + fLat) / farDeg)
    const fj0 = Math.floor((lon - fLon) / farDeg)
    const fj1 = Math.floor((lon + fLon) / farDeg)
    for (let gi = fi0; gi <= fi1; gi++) {
      const cLat = (gi + 0.5) * farDeg
      const cdx = (cLat - lat) * KM_PER_DEG_LAT
      for (let gj = fj0; gj <= fj1; gj++) {
        const cLon = (gj + 0.5) * farDeg
        const cdy = (cLon - lon) * KM_PER_DEG_LON * cosLat
        const cd2 = cdx * cdx + cdy * cdy
        if (cd2 < (innerKm - VEG_FAR_CELL_KM) * (innerKm - VEG_FAR_CELL_KM)
          || cd2 > (farRadiusKm + VEG_FAR_CELL_KM) * (farRadiusKm + VEG_FAR_CELL_KM)) continue
        const sx = gi * 17 + 401
        const sy = gj * 13 + 233
        const jitterLat = 0.12 + 0.76 * (hash2(sx + 1, sy + 2) * 0.5 + 0.5)
        const jitterLon = 0.12 + 0.76 * (hash2(sx + 5, sy + 7) * 0.5 + 0.5)
        const pLat = clampLat((gi + jitterLat) * farDeg)
        const pLon = (gj + jitterLon) * farDeg
        const dx = (pLat - lat) * KM_PER_DEG_LAT
        const dy = (pLon - lon) * KM_PER_DEG_LON * cosLat
        const d = Math.hypot(dx, dy)
        if (d < innerKm || d > farRadiusKm) continue
        const ramp = smoothstepRange(innerKm, midRadiusKm * 1.05, d)
        const decay = Math.pow(Math.max(0.05, midRadiusKm * 0.9) / Math.max(d, midRadiusKm * 0.9), 1.0)
        const weight = ramp * decay
        const accept = hash2(gi * 23 + 7, gj * 29 + 3) * 0.5 + 0.5
        if (accept > weight) continue
        const cover = forestCoverAt(pLon, pLat)
        if (cover <= 0 || accept > cover * weight) continue
        const spec = forestSpecAt(pLon, pLat)
        if (!spec || !spec.models.length) continue
        const ground = treeGroundAt(refined, pLon, pLat, false, cosLat)
        if (!dryScatterPoint(ground.h, pLon, pLat)) continue
        const snowy = snowCoverAt(pLon, pLat, ground.h, ground.slope) >= 0.28 ? 1 : 0
        let size = spec.height * (0.8 + (hash2(gi * 13 + 7, gj * 19 + 11) * 0.5 + 0.5) * 0.5)
        const embed = Math.min(size * 0.3, 0.2 + size * 0.22 * Math.min(2.2, ground.slope))
        size += embed
        const height = ground.h - seaLevelM - embed
        const tint = hash2(gi * 23 + 13, gj * 29 + 17)
        all.push(pLon, pLat, height, size, spec.conifer ? 11 : 10, tint, ground.gE, ground.gN, ground.h - seaLevelM, snowy)
      }
    }
  }
  return Float32Array.from(all)
}

function clampLat(value: number): number {
  return Math.max(-89.9, Math.min(89.9, value))
}

function hash01(a: number, b: number): number {
  return hash2(a, b) * 0.5 + 0.5
}

/** Ground-cover scatter (grass meadows, shrubs/ferns/flowers, rocks) on
 *  world-anchored near-camera grids. The default 0.38 km disk covers the
 *  camera's 250 m fade horizon plus the 110 m rebuild hysteresis so moving
 *  the camera never exposes a visible pop-in ring. Records use the same
 *  10-float layout as trees, with kinds GROUND_COVER_KIND_BASE + model. */
const GROUND_COVER_RADIUS_KM = 0.38
const COVER_GRASS_CELL_KM = 0.0025
const COVER_SHRUB_CELL_KM = 0.011
const COVER_ROCK_CELL_KM = 0.015

function groundCoverScatter(
  job: Extract<InMessage, { type: 'cover' }>, refined: RefinedWindow[] = [],
): Float32Array {
  if (!cells || !cellIdMap || !forestField) return new Float32Array(0)
  const channel = cells
  const lat = job.lat
  const lon = job.lon
  const cosLat = Math.max(0.05, Math.cos(lat * Math.PI / 180))
  const radiusKm = Math.max(0.12, Math.min(0.8, job.radiusKm ?? GROUND_COVER_RADIUS_KM))
  const all: number[] = []
  const avgKm = (KM_PER_DEG_LAT + KM_PER_DEG_LON) / 2
  const pushCover = (
    pLon: number, pLat: number, ground: { h: number; slope: number; gE: number; gN: number },
    size: number, model: number, tint: number, embedFactor: number, dry = 0,
  ) => {
    const embed = Math.min(
      size * embedFactor, 0.02 + size * embedFactor * 0.6 * Math.min(2, ground.slope),
    )
    // For cover records the last float carries the biome dryness (0..1)
    // instead of the trees' snowy flag; grass/fern geometry uses it to tint
    // the cards toward the local ground-detail palette.
    all.push(
      pLon, pLat, ground.h - seaLevelM - embed, size + embed, GROUND_COVER_KIND_BASE + model,
      tint, ground.gE, ground.gN, ground.h - seaLevelM, dry,
    )
  }
  const pass = (
    cellKm: number, salt: number,
    visit: (pLat: number, pLon: number, h1: number, h2: number, h3: number, gi: number, gj: number) => void,
  ) => {
    const cellDeg = cellKm / avgKm
    const rLat = radiusKm / KM_PER_DEG_LAT
    const rLon = radiusKm / (KM_PER_DEG_LON * cosLat)
    const i0 = Math.floor((lat - rLat) / cellDeg)
    const i1 = Math.floor((lat + rLat) / cellDeg)
    const j0 = Math.floor((lon - rLon) / cellDeg)
    const j1 = Math.floor((lon + rLon) / cellDeg)
    for (let gi = i0; gi <= i1; gi++) {
      const cLat = (gi + 0.5) * cellDeg
      const cdx = (cLat - lat) * KM_PER_DEG_LAT
      for (let gj = j0; gj <= j1; gj++) {
        const cLon = (gj + 0.5) * cellDeg
        const cdy = (cLon - lon) * KM_PER_DEG_LON * cosLat
        if (cdx * cdx + cdy * cdy > radiusKm * radiusKm) continue
        const sx = gi * 37 + salt
        const sy = gj * 41 + salt * 3
        const jitterLat = 0.12 + 0.76 * hash01(sx + 1, sy + 2)
        const jitterLon = 0.12 + 0.76 * hash01(sx + 5, sy + 7)
        const pLat = clampLat((gi + jitterLat) * cellDeg)
        const pLon = (gj + jitterLon) * cellDeg
        const dx = (pLat - lat) * KM_PER_DEG_LAT
        const dy = (pLon - lon) * KM_PER_DEG_LON * cosLat
        if (dx * dx + dy * dy > radiusKm * radiusKm) continue
        visit(pLat, pLon, hash01(sx + 11, sy + 13), hash01(sx + 17, sy + 19), hash01(sx + 23, sy + 29), gi, gj)
      }
    }
  }

  // Meadow patches: dense on grassland/savanna, moderate under forest canopy,
  // suppressed on steep slopes and where snow covers the ground.
  pass(COVER_GRASS_CELL_KM, 101, (pLat, pLon, h1, h2, h3, gi, gj) => {
    const ci = cellIndexAtDeg(pLon, pLat)
    if (ci === undefined || channel.lake[ci] || channel.ice[ci] > 1) return
    const biome = channel.biome[ci] ?? ''
    const rule = GROUND_COVER_RULES[biome] ?? GROUND_COVER_FALLBACK
    if (rule.grass <= 0 || !rule.grassModels.length || h1 > rule.grass) return
    const ground = treeGroundAt(refined, pLon, pLat, true, cosLat)
    if (!dryScatterPoint(ground.h, pLon, pLat)) return
    if (snowCoverAt(pLon, pLat, ground.h, ground.slope) >= 0.12) return
    const slopeMul = 1 - smoothstepRange(0.35, 0.8, ground.slope)
    const forestMul = 1 - 0.35 * forestCoverAt(pLon, pLat)
    if (h2 > slopeMul * forestMul) return
    const rand = hash01(gi * 43 + 9, gj * 47 + 3)
    const model = rule.grassModels[Math.min(rule.grassModels.length - 1, Math.floor(h3 * rule.grassModels.length))]
    // `size` is the visible card content height in metres: single tufts are
    // knee-high, multi-clump strips stay ankle-to-shin-high while spreading
    // wider through their card aspect ratio.
    const baseH = model <= 2 ? 0.26 + rand * 0.22 : 0.20 + rand * 0.18
    const size = baseH * (rule.grassScale ?? 1)
    pushCover(pLon, pLat, ground, size, model, hash2(gi * 53 + 7, gj * 59 + 11), 0.1, GROUND_COVER_DRY[biome] ?? 0.3)
  })

  // Shrubs, ferns and flowers: a sparse shrub-layer accent that tolerates
  // steeper ground than grass and prefers forest/shrub biomes.
  pass(COVER_SHRUB_CELL_KM, 211, (pLat, pLon, h1, h2, h3, gi, gj) => {
    const ci = cellIndexAtDeg(pLon, pLat)
    if (ci === undefined || channel.lake[ci] || channel.ice[ci] > 1) return
    const biome = channel.biome[ci] ?? ''
    const rule = GROUND_COVER_RULES[biome] ?? GROUND_COVER_FALLBACK
    if (rule.shrub <= 0 || !rule.shrubModels.length || h1 > rule.shrub) return
    const ground = treeGroundAt(refined, pLon, pLat, true, cosLat)
    if (!dryScatterPoint(ground.h, pLon, pLat)) return
    if (snowCoverAt(pLon, pLat, ground.h, ground.slope) >= 0.12) return
    if (h2 > 1 - smoothstepRange(0.7, 1.35, ground.slope)) return
    const rand = hash01(gi * 61 + 13, gj * 67 + 17)
    const model = rule.shrubModels[Math.min(rule.shrubModels.length - 1, Math.floor(h3 * rule.shrubModels.length))]
    let size = model === 6 ? 0.55 + rand * 0.75
      : model === 7 ? 0.5 + rand * 0.6
        : model === 8 ? 0.28 + rand * 0.3
          : 0.28 + rand * 0.22
    size *= rule.shrubScale ?? 1
    pushCover(pLon, pLat, ground, size, model, hash2(gi * 71 + 19, gj * 73 + 23), 0.16, GROUND_COVER_DRY[biome] ?? 0.3)
  })

  // Rocks and boulders: more frequent on steep/alpine/desert ground, allowed
  // on light snow cover (bare rock outcrops) but not on deep snow.
  pass(COVER_ROCK_CELL_KM, 307, (pLat, pLon, h1, h2, h3, gi, gj) => {
    const ci = cellIndexAtDeg(pLon, pLat)
    if (ci === undefined || channel.lake[ci] || channel.ice[ci] > 1) return
    const rule = GROUND_COVER_RULES[channel.biome[ci] ?? ''] ?? GROUND_COVER_FALLBACK
    if (rule.rock <= 0 || h1 > rule.rock) return
    const ground = treeGroundAt(refined, pLon, pLat, true, cosLat)
    if (!dryScatterPoint(ground.h, pLon, pLat)) return
    if (snowCoverAt(pLon, pLat, ground.h, ground.slope) >= 0.35) return
    if (h2 > 0.55 + 0.45 * smoothstepRange(0.15, 0.8, ground.slope)) return
    const rand = hash01(gi * 79 + 29, gj * 83 + 31)
    const model = 11 + Math.min(2, Math.floor(h3 * 3))
    const size = (0.42 + rand * rand * 1.0) * (rule.rockScale ?? 1)
    pushCover(pLon, pLat, ground, size, model, hash2(gi * 89 + 37, gj * 97 + 41), 0.35)
  })

  return Float32Array.from(all)
}

self.onmessage = async (event: MessageEvent<InMessage>) => {
  const message = event.data
  try {
    if (message.type === 'init') {
      if (repoReloadTimer !== null) { clearTimeout(repoReloadTimer); repoReloadTimer = null }
      clearTileCaches('all')
      seaLevelM = message.seaLevelM
      radiusKm = message.radiusKm
      elevMinM = message.elevMinM
      elevMaxM = message.elevMaxM
      cellIdMap = message.cellIdMap
      cellMapWidth = message.cellMapWidth
      cellMapHeight = message.cellMapHeight
      cells = message.cells
      tables = message.tables
      repoUrl = message.repoUrl
      tier = message.tier
      byId = new Map()
      for (let i = 0; i < message.cells.ids.length; i++) byId.set(message.cells.ids[i], i)
      buildColorField()
      // The full-resolution field may have finished while the cell index
      // was being built. Never replace its pixel scale with the coarser one.
      if (!truth) {
        const decodeStart = performance.now()
        const raster = await readElevationPng(message.exchangeBlob, elevMinM, elevMaxM)
        stats.exchangeDecodeMs = performance.now() - decodeStart
        if (!truth) {
          exchange = floatField(raster)
          sourcePixelKm = 360 / raster.width * KM_PER_DEG_LON
        }
      }
      if (message.statusUrl) {
        try {
          const response = await fetch(message.statusUrl)
          if (response.ok) {
            const status = await response.json() as {
              charts?: Array<{ tile_boxes?: Array<{ tile_row: number; tile_col: number; lat_min: number; lat_max: number; lon_min: number; lon_max: number }> }>
            }
            coverage = (status.charts ?? []).flatMap((chart, ci) => (chart.tile_boxes ?? []).map(box => ({
              id: `${ci}/${box.tile_row}/${box.tile_col}`,
              latMin: box.lat_min, latMax: box.lat_max, lonMin: box.lon_min, lonMax: box.lon_max,
            })))
          }
        } catch {
          coverage = []
        }
      }
      coverage = exploreCoverage(message.sources, coverage, tier, radiusKm)
      self.postMessage({ type: 'ready', stats: { ...stats, repoAvailable: coverage.length > 0, truthReady: truth !== null } })
      return
    }
    if (message.type === 'truth') {
      const started = performance.now()
      const { minM, maxM } = message
      const raster = await readElevationPng(message.blob, minM, maxM)
      truth = quantizedField(raster, raster.depth, minM, maxM)
      exchange = null
      sourcePixelKm = 360 / raster.width * KM_PER_DEG_LON
      clearTileCaches('all')
      stats.truthDecodeMs = performance.now() - started
      self.postMessage({ type: 'truthReady', stats: { ...stats, repoAvailable: coverage.length > 0, truthReady: true } })
      return
    }
    if (message.type === 'prefetch') {
      // Start repository reads at jump time so they overlap the camera flight
      // instead of serialising after landing (the coarse-then-wait gap). Cover
      // the whole level-5 Cesium tiling-scheme tile around the target: every
      // refined terrain tile Cesium requests over the target is a descendant of
      // it, so pre-warming these windows keeps coarse parent loads from blocking
      // the fine tiles on arrival.
      const l5SpanDeg = 180 / (1 << 5)
      const lonIdx = Math.floor((message.lon + 180) / l5SpanDeg)
      const latIdx = Math.floor((90 - message.lat) / l5SpanDeg)
      const west = -180 + lonIdx * l5SpanDeg
      const east = west + l5SpanDeg
      const north = 90 - latIdx * l5SpanDeg
      const south = north - l5SpanDeg
      const hits = coverage.filter(box => intersects(box, west, east, south, north))
      await Promise.all(hits.map(box => repoTileWindow(box)))
      postStats()
      return
    }
    if (message.type === 'tables') {
      tables = message.tables
      buildColorField()
      clearTileCaches('imagery')
      return
    }
    if (message.type === 'stats') {
      postStats()
      return
    }
    if (message.type === 'cityHeights') {
      const windows = await refinedWindows(message, true)
      const points = message.points
      const samples = new Float32Array(points.length / 2)
      for (let i = 0; i < samples.length; i++) {
        const lon = points[2 * i], lat = points[2 * i + 1]
        const raw = windows.length ? refinedAt(windows, lon, lat, 0, true) : NaN
        samples[i] = surfaceHeight(raw, lon, lat, 0)
      }
      const buffer = samples.buffer
      postWithTransfer({ type: 'result', id: message.id, kind: 'cityHeights', buffer }, [buffer])
      return
    }
    if (message.type === 'probe') {
      const lat = message.lat
      const lon = message.lon
      const latRad = lat * Math.PI / 180
      const lonRad = lon * Math.PI / 180
      const halfAng = 0.5 / radiusKm
      const cosL = Math.max(0.05, Math.cos(latRad))
      const rect = {
        x: 0, y: 0, level: 0, width: 16, height: 16,
        west: lonRad - halfAng / cosL, east: lonRad + halfAng / cosL,
        south: latRad - halfAng, north: latRad + halfAng,
        id: message.id, type: 'heights' as const,
      }
      const refined = await refinedWindows(rect, message.waitRefine === true)
      let raw = refined.length ? refinedAt(refined, lon, lat, 0, true) : NaN
      const usedRefined = Number.isFinite(raw)
      if (!Number.isFinite(raw)) {
        if (truth) raw = truth.at(lon, lat)
        else if (exchange) raw = exchange.at(lon, lat)
        else raw = seaLevelM
      }
      const lake = raw > seaLevelM && isLakeAtDeg(lon, lat)
      const probe = new Float32Array([raw, usedRefined ? 1 : 0, lake ? 1 : 0, seaLevelM])
      const buffer = probe.buffer as ArrayBuffer
      postWithTransfer({ type: 'result', id: message.id, kind: 'probe', buffer }, [buffer])
      return
    }
    if (message.type === 'vegetation') {
      // Match the entire scatter grid, including the far cluster ring. Its
      // geographic spacing is defined by KM_PER_DEG_* above.
      const scatterKm = Math.max(0.1, message.midRadiusKm ?? 2, message.farRadiusKm ?? 6)
      const rAng = scatterKm / Math.min(KM_PER_DEG_LAT, KM_PER_DEG_LON) * Math.PI / 180
      const cosL = Math.max(0.05, Math.cos(message.lat * Math.PI / 180))
      const rect = {
        x: 0, y: 0, level: 0, width: 256, height: 256,
        west: message.lon * Math.PI / 180 - rAng / cosL, east: message.lon * Math.PI / 180 + rAng / cosL,
        south: message.lat * Math.PI / 180 - rAng, north: message.lat * Math.PI / 180 + rAng,
        id: message.id, type: 'heights' as const,
      }
      const refined = await refinedWindows(rect)
      const trees = vegetationScatter(message, refined)
      const buffer = trees.buffer as ArrayBuffer
      postWithTransfer({ type: 'result', id: message.id, kind: 'vegetation', buffer }, [buffer])
      return
    }
    if (message.type === 'cover') {
      const scatterKm = Math.max(0.12, Math.min(0.8, message.radiusKm ?? GROUND_COVER_RADIUS_KM))
      const rAng = scatterKm / radiusKm
      const cosL = Math.max(0.05, Math.cos(message.lat * Math.PI / 180))
      const rect = {
        x: 0, y: 0, level: 0, width: 256, height: 256,
        west: message.lon * Math.PI / 180 - rAng / cosL, east: message.lon * Math.PI / 180 + rAng / cosL,
        south: message.lat * Math.PI / 180 - rAng, north: message.lat * Math.PI / 180 + rAng,
        id: message.id, type: 'heights' as const,
      }
      const refined = await refinedWindows(rect)
      const cover = groundCoverScatter(message, refined)
      const buffer = cover.buffer as ArrayBuffer
      postWithTransfer({ type: 'result', id: message.id, kind: 'cover', buffer }, [buffer])
      return
    }
    if (message.type === 'terrainMesh') {
      const meshBuffer = await terrainMesh(message)
      postWithTransfer({ type: 'result', id: message.id, kind: 'terrainMesh', buffer: meshBuffer }, [meshBuffer])
      postStats()
      return
    }
    const result = message.type === 'heights' ? await heights(message) : await imagery(message)
    const buffer = result.buffer as ArrayBuffer
    postWithTransfer({ type: 'result', id: message.id, kind: message.type, buffer }, [buffer])
    postStats()
  } catch (error) {
    if ('id' in message) {
      self.postMessage({ type: 'error', id: message.id, message: String(error) })
    } else {
      self.postMessage({ type: 'fatal', message: String(error) })
    }
  }
}
