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
import type {
  ExploreCellChannels, ExploreTileMessage, ExploreWorkerRequest,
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

interface CoverageBox {
  id: string
  latMin: number
  latMax: number
  lonMin: number
  lonMax: number
}

interface RefinedWindow {
  values: Float32Array
  width: number
  height: number
  centerLat: number
  centerLon: number
  spanKm: number
}

type CellChannels = ExploreCellChannels
type TileMessage = ExploreTileMessage
type InMessage = ExploreWorkerRequest

let exchange: Field | null = null
let truth: Field | null = null
let sourcePixelKm = 20
let seaLevelM = 0
let radiusKm = 6371
let elevMinM = -1
let elevMaxM = 1
let truthMinM = -1
let truthMaxM = 1
let cellIdMap: Uint32Array | null = null
let colorField: Float32Array | null = null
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

/** Smooth land-reflectance field over the cell map: water cells carry a land
 *  fallback colour (the composer's ocean branch paints sea from depth anyway), so
 *  bilinear sampling gives satellite-like soft biome transitions instead of hard
 *  cell blocks, while coastlines stay truth/refined-authoritative. */
function buildColorField(): void {
  if (!cellIdMap || !cells || !tables) return
  const n = cellMapWidth * cellMapHeight
  const field = new Float32Array(n * 3)
  const fallback = tables.reflectance.grassland ?? [0.42, 0.4, 0.3]
  for (let i = 0; i < n; i++) {
    const ci = byId.get(cellIdMap[i])
    let rgb = fallback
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
    }
    field[i * 3] = rgb[0]
    field[i * 3 + 1] = rgb[1]
    field[i * 3 + 2] = rgb[2]
  }
  colorField = field
}

function landColorAt(lon: number, lat: number): [number, number, number] {
  const field = colorField!
  const mx = ((((lon + 180) % 360) + 360) % 360) / 360 * (cellMapWidth - 1)
  const my = Math.max(0, Math.min(cellMapHeight - 1, (90 - lat) / 180 * (cellMapHeight - 1)))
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

/** Tile ground span (km) from its radian rectangle, for footprint sizing. */
function tileSpanKm(job: TileMessage): number {
  const centerLat = (job.north + job.south) / 2
  return Math.max((job.east - job.west) * Math.cos(centerLat), job.north - job.south) * radiusKm
}

function windowAt(window: RefinedWindow, lon: number, lat: number): number {
  const halfLon = window.spanKm / 2 / (KM_PER_DEG_LON * Math.cos(window.centerLat * Math.PI / 180))
  const halfLat = window.spanKm / 2 / KM_PER_DEG_LAT
  let dLon = lon - window.centerLon
  if (dLon > 180) dLon -= 360
  if (dLon < -180) dLon += 360
  const col = (dLon + halfLon) / (2 * halfLon) * (window.width - 1)
  const row = (halfLat - (lat - window.centerLat)) / (2 * halfLat) * (window.height - 1)
  if (col < 0 || row < 0 || col > window.width - 1 || row > window.height - 1) return NaN
  const x0 = Math.floor(col)
  const y0 = Math.floor(row)
  const x1 = Math.min(window.width - 1, x0 + 1)
  const y1 = Math.min(window.height - 1, y0 + 1)
  const tx = col - x0
  const ty = row - y0
  const at = (x: number, y: number) => window.values[y * window.width + x]
  const top = at(x0, y0) * (1 - tx) + at(x1, y0) * tx
  const bottom = at(x0, y1) * (1 - tx) + at(x1, y1) * tx
  return top * (1 - ty) + bottom * ty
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
  const centerLat = (box.latMin + box.latMax) / 2
  const centerLon = (box.lonMin + box.lonMax) / 2
  const spanKm = Math.max(
    (box.lonMax - box.lonMin) * KM_PER_DEG_LON * Math.cos(centerLat * Math.PI / 180),
    (box.latMax - box.latMin) * KM_PER_DEG_LAT,
  ) * 1.02
  const params = new URLSearchParams({
    lat: String(centerLat), lon: String(centerLon), span_km: String(spanKm),
    span_km_y: String(spanKm), tier, size: String(spanKm <= 120 ? 257 : 129),
  })
  const task = (async () => {
    await acquireRepoSlot()
    const started = performance.now()
    try {
      const response = await fetch(`${repoUrl}${repoUrl!.includes('?') ? '&' : '?'}${params}`)
      stats.refinedFetches++
      stats.refinedFetchMs += performance.now() - started
      if (response.status === 204 || !response.ok) return null
      const { values, width, height } = await readNpyFloat32(await response.blob())
      return { values, width, height, centerLat, centerLon, spanKm }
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
async function refinedWindows(job: TileMessage): Promise<RefinedWindow[]> {
  if (!coverage.length || !repoUrl) return []
  // Coarse tiles span continents: refinement detail is invisible there, and
  // waiting on repository reads would hold half the globe hostage at entry.
  if (tileSpanKm(job) > 300) return []
  const west = job.west * 180 / Math.PI
  const east = job.east * 180 / Math.PI
  const south = job.south * 180 / Math.PI
  const north = job.north * 180 / Math.PI
  const hits = coverage.filter(box => box.latMax >= south && box.latMin <= north && box.lonMax >= west && box.lonMin <= east)
  if (!hits.length) return []
  const windows = await Promise.all(hits.map(box => repoTileWindow(box)))
  return windows.filter((w): w is RefinedWindow => w !== null)
}

function refinedAt(windows: RefinedWindow[], lon: number, lat: number): number {
  for (const window of windows) {
    const h = windowAt(window, lon, lat)
    if (Number.isFinite(h)) return h
  }
  return NaN
}

/** Terrain heights: row 0 = north, col 0 = west, edges inclusive (Cesium's
 *  heightmap convention). Ocean is clamped to sea level so the sea reads flat. */
async function heights(job: TileMessage): Promise<Float32Array> {
  const started = performance.now()
  const refined = await refinedWindows(job)
  const out = new Float32Array(job.width * job.height)
  const dLat = (job.north - job.south) / (job.height - 1)
  const dLon = (job.east - job.west) / (job.width - 1)
  let refinedSamples = 0
  for (let j = 0; j < job.height; j++) {
    const lat = (job.north - j * dLat) * 180 / Math.PI
    for (let i = 0; i < job.width; i++) {
      const lon = (job.west + i * dLon) * 180 / Math.PI
      let h = refined.length ? refinedAt(refined, lon, lat) : NaN
      if (Number.isFinite(h)) refinedSamples++
      else h = smoothHeight(lon, lat, tileSpanKm(job) / (job.width - 1))
      out[j * job.width + i] = Math.max(h, seaLevelM) - seaLevelM
    }
  }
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
  const refined = await refinedWindows(job)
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
  const shade = new Float32Array(n)
  const footprint = tileSpanKm(job) / job.width
  for (let j = 0; j < h; j++) {
    const lat = (job.north - (j + 0.5) * dLat) * 180 / Math.PI
    const mapRow = Math.max(0, Math.min(cellMapHeight - 1, Math.round((90 - lat) / 180 * (cellMapHeight - 1))))
    for (let i = 0; i < w; i++) {
      const lon = (job.west + (i + 0.5) * dLon) * 180 / Math.PI
      const k = j * w + i
      const mapCol = Math.max(0, Math.min(cellMapWidth - 1, Math.round((((lon + 180) % 360) + 360) % 360 / 360 * (cellMapWidth - 1))))
      const ci = byId.get(cellIdMap![mapRow * cellMapWidth + mapCol])
      const refinedH = refined.length ? refinedAt(refined, lon, lat) : NaN
      // Footprint mean plus its gradient: the same four samples give a hillshade.
      const field = truth ?? exchange
      const box = Math.max(footprint, sourcePixelKm)
      const dLonBox = box / 4 / (KM_PER_DEG_LON * Math.max(0.05, Math.cos(lat * Math.PI / 180)))
      const dLatBox = box / 4 / KM_PER_DEG_LAT
      const s00 = field ? field.at(lon - dLonBox, lat - dLatBox) : 0
      const s10 = field ? field.at(lon + dLonBox, lat - dLatBox) : 0
      const s01 = field ? field.at(lon - dLonBox, lat + dLatBox) : 0
      const s11 = field ? field.at(lon + dLonBox, lat + dLatBox) : 0
      const global = (s00 + s10 + s01 + s11) / 4
      const gx = ((s10 + s11) - (s00 + s01)) / (2 * box)
      const gy = ((s01 + s11) - (s00 + s10)) / (2 * box)
      shade[k] = Math.max(0.55, Math.min(1.35, 1 + (gx * -0.6 + gy * -0.6) * 0.002))
      // One surface for geometry and colour: truth, or the refinement window where
      // it covers, so the painted coastline is exactly the rendered coastline.
      const surface = Number.isFinite(refinedH) ? refinedH : global
      const land = surface > seaLevelM
      input.finalM[k] = surface
      input.baseM[k] = surface
      input.landMask[k] = land ? 1 : 0
      const rgb = landColorAt(lon, lat)
      input.biomeRgb[k * 3] = rgb[0]
      input.biomeRgb[k * 3 + 1] = rgb[1]
      input.biomeRgb[k * 3 + 2] = rgb[2]
      if (land && ci !== undefined && channel.elevation[ci] > seaLevelM) {
        input.lake[k] = channel.lake[ci]
        input.iceM[k] = channel.ice[ci]
      }
    }
  }
  const rgba = composeSurface(input)
  for (let k = 0; k < n; k++) {
    if (!input.landMask[k]) continue
    const f = shade[k]
    rgba[k * 4] = Math.max(0, Math.min(255, Math.round(rgba[k * 4] * f)))
    rgba[k * 4 + 1] = Math.max(0, Math.min(255, Math.round(rgba[k * 4 + 1] * f)))
    rgba[k * 4 + 2] = Math.max(0, Math.min(255, Math.round(rgba[k * 4 + 2] * f)))
  }
  stats.imageryTiles++
  stats.imageryMs += performance.now() - started
  return rgba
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

self.onmessage = async (event: MessageEvent<InMessage>) => {
  const message = event.data
  try {
    if (message.type === 'init') {
      const started = performance.now()
      seaLevelM = message.seaLevelM
      radiusKm = message.radiusKm
      elevMinM = message.elevMinM
      elevMaxM = message.elevMaxM
      truthMinM = message.truthMinM
      truthMaxM = message.truthMaxM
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
      const raster = await readElevationPng(message.exchangeBlob, elevMinM, elevMaxM)
      exchange = floatField(raster)
      sourcePixelKm = 360 / raster.width * KM_PER_DEG_LON
      stats.exchangeDecodeMs = performance.now() - started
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
      self.postMessage({ type: 'ready', stats: { ...stats, repoAvailable: coverage.length > 0, truthReady: false } })
      return
    }
    if (message.type === 'truth') {
      const started = performance.now()
      const raster = await readElevationPng(message.blob, truthMinM, truthMaxM)
      truth = quantizedField(raster, raster.depth, truthMinM, truthMaxM)
      sourcePixelKm = 360 / raster.width * KM_PER_DEG_LON
      stats.truthDecodeMs = performance.now() - started
      self.postMessage({ type: 'truthReady', stats: { ...stats, repoAvailable: coverage.length > 0, truthReady: true } })
      return
    }
    if (message.type === 'prefetch') {
      // Start repository reads at jump time so they overlap the camera flight
      // instead of serialising after landing (the coarse-then-wait gap).
      const halfLat = message.spanKm / 2 / KM_PER_DEG_LAT
      const halfLon = message.spanKm / 2 / (KM_PER_DEG_LON * Math.max(0.05, Math.cos(message.lat * Math.PI / 180)))
      const hits = coverage.filter(box => box.latMax >= message.lat - halfLat && box.latMin <= message.lat + halfLat
        && box.lonMax >= message.lon - halfLon && box.lonMin <= message.lon + halfLon)
      await Promise.all(hits.map(box => repoTileWindow(box)))
      postStats()
      return
    }
    if (message.type === 'tables') {
      tables = message.tables
      buildColorField()
      return
    }
    if (message.type === 'stats') {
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