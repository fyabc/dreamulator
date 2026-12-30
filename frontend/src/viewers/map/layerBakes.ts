/**
 * layerBakes — CPU bake of per-layer textures (Step 3 of the layer refactor,
 * see docs/design/pipelines/map/map-system.md).
 *
 * Each layer KIND is baked into its own DataTexture, keyed only by DATA
 * dependencies (elevation, mesh, cell-id map, sizing) — never by opacity.
 * Opacity is applied later on the GPU (useGPUTerrain's composite pass), so
 * slider drags cost a uniform update instead of a re-bake.
 *
 * Terrain pixels and common climate previews are produced in a worker.
 * Explicit layer selections share the same rasterizer and texture cache.
 */

import { plateColors } from './plateColors'
import { inlandLake } from './rasterDomain'
import type { TerrainSource } from './elevationSource'
import * as THREE from 'three'
import { withGlobalAnisotropy } from './textureQuality'
import { mark } from '../../utils/perf'
import type { CVTMesh, VoronoiCell, BoundaryType } from './types'
import type { CellIdMap } from './useCellIdMap'
import type { MonthlyClimateData } from '../../api/monthlyClimate'
import type { YearlyClimateData } from '../../api/yearlyClimate'
import { displayKoppenClass, koppenClassColor } from './koppenDownscale'
import { scalarColor, scalarMonthValues, scalarScale, scalarValue, type ScalarLayer } from './scalarLayers'
import {
  PROVINCE_COLORS,
  KOPPEN_COLORS,
  uccClassColor,
  WHITTAKER_COLORS,
  SOIL_COLORS,
} from './utils/colorScales'
import { bakeCellLayer, bakeTerrainBuffers, type TerrainJob, type TerrainBuffers } from './terrainBuffers'

export { DEFAULT_WATER_DEPTH_FACTOR, makeTerrainColor } from './utils/terrainColor'

// ---------------------------------------------------------------------------
// Colour constants (moved from useGPUTerrain)
// ---------------------------------------------------------------------------

function hexRgb(hex: string): [number, number, number] {
  const h = hex.replace('#', '')
  return [
    parseInt(h.substring(0, 2), 16),
    parseInt(h.substring(2, 4), 16),
    parseInt(h.substring(4, 6), 16),
  ]
}

const BOUNDARY_COLORS: Record<BoundaryType, [number, number, number]> = {
  convergent: hexRgb('#e53935'),
  divergent: hexRgb('#43a047'),
  transform: hexRgb('#fdd835'),
}

/** Crust colours for interior cells (no boundary type) in the boundaries layer. */
const CRUST_INTERIOR_COLORS: Record<string, [number, number, number]> = {
  continental:   hexRgb('#c8a96e'),  // warm beige
  oceanic:       hexRgb('#4a7a9e'),  // muted blue
  transitional:  hexRgb('#8ea87a'),  // olive green
}

/** Hotspot chain colour — magenta-pink, distinct from convergent red. */
const HOTSPOT_COLOR: [number, number, number] = hexRgb('#e040fb')

/** Interior landform colours — paleo-orogeny (brown), rift (teal),
 *  strike-slip transform (gold) and intermontane basin (saddle brown). */
const LANDFORM_COLORS: Record<string, [number, number, number]> = {
  orogeny: hexRgb('#b8860b'),  // dark goldenrod
  rift:    hexRgb('#008080'),  // teal
  transform: hexRgb('#d4a017'),  // gold (strike-slip fault)
  basin:   hexRgb('#8b5a2b'),  // saddle brown (intermontane basin)
}

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface LayerTextures {
  /** Hypsometric tint per-cell (thematic, half-res). Default map mode. */
  terrainThematic: THREE.DataTexture
  /** terrainThematic with coastlines baked in — used by the 3D globe so it
   *  doesn't need the FBO composite pass just for coastline overlay. */
  terrainWithCoastlines: THREE.DataTexture
  /** Binary land/sea per-cell (thematic, half-res). */
  landseaThematic: THREE.DataTexture
  /** Per-cell thematic colour (Köppen), alpha=0 where no data. Half res. */
  koppen: THREE.DataTexture
  /** Per-cell fill colour (plates), alpha=0 where no data. Half res. */
  plates: THREE.DataTexture
  /** Per-cell feature colour (boundaries/crust), alpha=0 where no data. Half res. */
  boundaries: THREE.DataTexture
  /** Coastline outline shared by the thematic layers. */
  coastlines: THREE.DataTexture
  /** Whittaker biome thematic (per-cell categorical). Half res. */
  biomes: THREE.DataTexture
  /** NPP heatmap thematic (per-cell continuous). Half res. */
  npp: THREE.DataTexture
  /** Civilization cradle thematic (per-cell highlight). Half res. */
  domesticable: THREE.DataTexture
  /** Habitable coast thematic (宜居海岸, per-cell boolean). Half res. */
  habitable: THREE.DataTexture
  /** Agricultural core thematic (农业核心区, per-cell boolean). Half res. */
  agriculture: THREE.DataTexture
  /** USDA soil order thematic (per-cell categorical). Half res. */
  soil: THREE.DataTexture
  /** Biogeographic province thematic (per-cell categorical). Half res. */
  provinces: THREE.DataTexture
  /** Annual mean temperature thematic (per-cell continuous, diverging). Half res. */
  temperature: THREE.DataTexture
  /** Annual precipitation thematic (per-cell continuous, log-scaled). Half res. */
  precipitation: THREE.DataTexture
  /** ΔT error (model − zonal observed, diverging). Earth-only diagnostic. */
  temperatureError: THREE.DataTexture
  /** ΔP error (model − zonal observed, diverging). Earth-only diagnostic. */
  precipitationError: THREE.DataTexture
  /** Annual mean sea-level pressure thematic (per-cell continuous). Half res. */
  pressure: THREE.DataTexture
  /** Absolute annual-mean SLP (obs root only, diverging ±40 hPa). Half res. */
  slp: THREE.DataTexture
}

export interface BakeInputs {
  elevation: Float32Array       // normalised [0,1] heights, north-first rows
  width: number
  height: number
  seaLevel: number              // metres
  terrainSource?: TerrainSource
  meshWidth?: number
  meshHeight?: number
  elevMinM: number
  elevMaxM: number
  waterDepthFactor: number
  flipHorizontal: boolean       // column flip (SphereGeometry UV convention)
  cvtMesh: CVTMesh | null | undefined
  cellIdMap: CellIdMap | null | undefined
  /** Phone layout: skip the full-resolution coastline texture (it is another
   *  4096×2048 RGBA allocation and the device budget is already tight). */
  lowMemory?: boolean
}

// ---------------------------------------------------------------------------
// Module-level bake cache — survives component unmount/remount (route nav)
// ---------------------------------------------------------------------------

export type OverlayName = 'koppen' | 'plates' | 'boundaries' | 'biomes' | 'npp' | 'domesticable' |
  'habitable' | 'agriculture' | 'soil' | 'provinces' | 'temperature' | 'precipitation' |
  'temperatureError' | 'precipitationError' | 'pressure' | 'slp'

const OVERLAYS: readonly OverlayName[] = ['koppen', 'plates', 'boundaries', 'biomes', 'npp',
  'domesticable', 'habitable', 'agriculture', 'soil', 'provinces', 'temperature',
  'precipitation', 'temperatureError', 'precipitationError', 'pressure', 'slp']

/** Layers painted per cell (nearest magnification keeps category edges crisp). */
const CATEGORICAL: ReadonlySet<OverlayName> = new Set<OverlayName>(['koppen', 'plates',
  'boundaries', 'biomes', 'domesticable', 'habitable', 'agriculture', 'soil', 'provinces'])

const ALL_OVERLAYS: ReadonlySet<OverlayName> = new Set(OVERLAYS)

type RGB = [number, number, number]
type CellColors = Map<number, RGB>

interface BaseTextures {
  terrainThematic: THREE.DataTexture
  terrainWithCoastlines: THREE.DataTexture
  landseaThematic: THREE.DataTexture
  coastlines: THREE.DataTexture
}

interface BakeCache {
  inputs: BakeInputs
  raster: boolean
  textures: BaseTextures
}

let bakeCache: BakeCache | null = null
const overlayCache = new Map<OverlayName, THREE.DataTexture | null>()
let placeholderTexture: THREE.DataTexture | null = null

function sameRasterInputs(a: BakeInputs, b: BakeInputs): boolean {
  return a.elevation === b.elevation && a.width === b.width && a.height === b.height &&
    a.seaLevel === b.seaLevel && a.elevMinM === b.elevMinM && a.elevMaxM === b.elevMaxM &&
    a.waterDepthFactor === b.waterDepthFactor && a.flipHorizontal === b.flipHorizontal
}

// The ID raster is deterministic for a given mesh and resolution. Viewers
// can share textures even if they hold separate copies of the ID raster.
function sameMeshInputs(a: BakeInputs, b: BakeInputs): boolean {
  return a.meshWidth === b.meshWidth && a.meshHeight === b.meshHeight &&
    a.cvtMesh === b.cvtMesh && Boolean(a.lowMemory) === Boolean(b.lowMemory)
}

function rasterTerrain(inp: BakeInputs): boolean {
  return inp.terrainSource === 'raster' || !(inp.cvtMesh && inp.cvtMesh.cells.length) || !inp.cellIdMap
}

function transparentPlaceholder(): THREE.DataTexture {
  placeholderTexture ??= makeTexture(new Uint8Array([0, 0, 0, 0]), 1, 1)
  return placeholderTexture
}

function disposeBase(textures: BaseTextures): void {
  textures.terrainThematic.dispose()
  textures.terrainWithCoastlines.dispose()
  textures.landseaThematic.dispose()
  textures.coastlines.dispose()
}

/** Keep the CPU raster cache, but detach Three's per-renderer disposal
 * listeners. Otherwise each shared texture retains every former canvas. */
export function releaseLayerUploads(): void {
  if (bakeCache) disposeBase(bakeCache.textures)
  for (const texture of overlayCache.values()) texture?.dispose()
  placeholderTexture?.dispose()
}

function baseReady(inputs: BakeInputs): boolean {
  return !!bakeCache && sameRasterInputs(bakeCache.inputs, inputs) &&
    bakeCache.raster === rasterTerrain(inputs) && (bakeCache.raster || sameMeshInputs(bakeCache.inputs, inputs))
}

function installBase(inputs: BakeInputs, buffers: TerrainBuffers): void {
  if (bakeCache) disposeBase(bakeCache.textures)
  bakeCache = { inputs, raster: rasterTerrain(inputs), textures: baseTextures(buffers) }
  mark('layer-bake-end')
}

function createBakeWorker() {
  return new Worker(new URL('./terrainBake.worker.ts', import.meta.url), { type: 'module' })
}

export function prepareBase(inputs: BakeInputs, ready: () => void) {
  if (baseReady(inputs)) return
  mark('layer-bake-start')
  let worker: Worker | undefined
  let cancelled = false
  function finish(buffers: TerrainBuffers) {
    if (cancelled) return
    cancelled = true
    worker?.terminate()
    worker = undefined
    if (!baseReady(inputs)) installBase(inputs, buffers)
    ready()
  }
  function fallback() {
    if (!cancelled) finish(bakeTerrainBuffers(terrainJob(inputs)))
  }
  try {
    worker = createBakeWorker()
    worker.onmessage = (event: MessageEvent<TerrainBuffers>) => finish(event.data)
    worker.onerror = fallback
    worker.onmessageerror = fallback
    // The caller still uses elevation and cell IDs for picking and relief.
    worker.postMessage(terrainJob(inputs))
  } catch {
    fallback()
  }
  return () => {
    cancelled = true
    worker?.terminate()
    worker = undefined
  }
}

/** Synchronous entry for callers that need immediate results. */
export function getLayerTextures(inputs: BakeInputs, needed: ReadonlySet<OverlayName> = ALL_OVERLAYS): LayerTextures {
  if (!baseReady(inputs)) {
    mark('layer-bake-start')
    installBase(inputs, bakeTerrainBuffers(terrainJob(inputs)))
  }
  return cachedLayers(inputs, needed)!
}

let overlayInputs: BakeInputs | undefined

/** Keep the current world's raster visible while the mesh is being baked. */
export function cachedLayers(inputs: BakeInputs, needed: ReadonlySet<OverlayName>): LayerTextures | null {
  if (!bakeCache || !sameRasterInputs(bakeCache.inputs, inputs)) return null
  if (!overlayInputs || !sameRasterInputs(overlayInputs, inputs) || !sameMeshInputs(overlayInputs, inputs)) {
    for (const texture of overlayCache.values()) texture?.dispose()
    overlayCache.clear()
  }
  overlayInputs = inputs
  const width = inputs.meshWidth ?? inputs.width
  const height = inputs.meshHeight ?? inputs.height
  const overlays = {} as Record<OverlayName, THREE.DataTexture>
  for (const name of OVERLAYS) {
    // Empty palettes mean "this world has no data for the layer" (e.g. the
    // observed-Köppen earth root).  Keep the 1×1 placeholder so the renderer
    // falls back to the terrain instead of compositing a transparent sheet.
    if (!needed.has(name) || !inputs.cvtMesh?.cells.length || !inputs.cellIdMap) {
      overlays[name] = transparentPlaceholder()
      continue
    }
    let texture = overlayCache.get(name)
    if (texture === undefined) {
      mark(`layer-bake-${name}-start`)
      const colors = overlayColors(name, inputs.cvtMesh, inputs.seaLevel)
      texture = colors.size ? makeTexture(
        bakeCellLayer(colors, width, height, inputs.cellIdMap, inputs.flipHorizontal),
        width, height, CATEGORICAL.has(name) ? { nearestMag: true } : undefined,
      ) : null
      mark(`layer-bake-${name}-end`)
      overlayCache.set(name, texture)
    }
    overlays[name] = texture ?? transparentPlaceholder()
  }
  return {
    ...bakeCache.textures,
    ...overlays,
  }
}

// ---------------------------------------------------------------------------
// Bake implementation
// ---------------------------------------------------------------------------

interface MakeTextureOpts {
  rasterCoast?: boolean
  showLakes?: boolean
  /** Minification filter. Default NearestFilter — no mipmaps, crisp when zoomed out. */
  nearestMin?: boolean
  /** Build mipmaps for thin overlays (coastlines): without them a one-pixel
   *  line is sampled sparsely at full-map zoom and reads as a dashed edge. */
  mipmaps?: boolean
  /** Magnification filter. Default LinearFilter — smooth interpolation when zoomed in,
   *  eliminating the "pixel block" look at high zoom.  Set true only for categorical
   *  data (cell boundaries, plates) where crisp edges are more important. */
  nearestMag?: boolean
}

export function makeTexture(
  buf: Uint8Array, width: number, height: number, opts?: MakeTextureOpts,
): THREE.DataTexture {
  // A layer that was not baked keeps its 1x1 transparent placeholder even when
  // other layers are full size (a map with an elevation raster but no mesh).
  if (buf.length < width * height * 4) {
    width = 1
    height = 1
  }
  const tex = new THREE.DataTexture(buf as unknown as BufferSource, width, height, THREE.RGBAFormat)
  tex.userData.rasterCoast = opts?.rasterCoast
  tex.userData.showLakes = opts?.showLakes
  tex.wrapS = THREE.ClampToEdgeWrapping
  tex.wrapT = THREE.ClampToEdgeWrapping
  tex.minFilter = opts?.mipmaps ? THREE.LinearMipmapLinearFilter
    : opts?.nearestMin === false ? THREE.LinearFilter : THREE.NearestFilter
  tex.generateMipmaps = !!opts?.mipmaps
  tex.magFilter = opts?.nearestMag ? THREE.NearestFilter : THREE.LinearFilter
  // The baked RGB bytes are sRGB-encoded colour (not linear).  Marking them
  // sRGB lets the 3D globe's PBR (MeshStandardMaterial + ACES) decode them to
  // linear before lighting, and the 2D map round-trips decode→encode losslessly.
  tex.colorSpace = THREE.SRGBColorSpace
  withGlobalAnisotropy(tex)
  tex.needsUpdate = true
  return tex
}

export function oceanCell(cell: VoronoiCell, seaLevel: number): boolean {
  return cell.water_class != null ? cell.water_class === 'ocean' : cell.elevation < seaLevel
}

function boundaryColor(cell: VoronoiCell): RGB | undefined {
  // The terrain model propagates boundary types inland. Paint the plate
  // edge only, unless the older mesh lacks a distance field.
  const type = cell.boundary_type as BoundaryType | null
  if (type && (cell.distance_to_boundary_km == null || cell.distance_to_boundary_km <= 1e-6)) {
    return BOUNDARY_COLORS[type]
  }
  if (cell.hotspot_id) return HOTSPOT_COLOR
  if (cell.landform) return LANDFORM_COLORS[cell.landform]
  return CRUST_INTERIOR_COLORS[cell.crust_type || 'oceanic'] ?? CRUST_INTERIOR_COLORS.oceanic
}

function domesticableColor(cell: VoronoiCell, seaLevel: number): RGB | undefined {
  if (oceanCell(cell, seaLevel)) return
  const herb = cell.domesticable_tags?.includes('large_herbivores_high')
  const crop = cell.domesticable_tags?.includes('staple_crops_high')
  if (herb && crop) return [255, 215, 0]
  if (herb) return [255, 138, 101]
  return crop ? [129, 199, 132] : [45, 48, 55]
}

function overlayColors(name: OverlayName, mesh: CVTMesh, seaLevel: number): CellColors {
  const colors: CellColors = new Map()
  paintOverlay(name, mesh, seaLevel, (id, rgb) => colors.set(id, rgb))
  return colors
}

export function paintOverlay(name: OverlayName, mesh: CVTMesh, seaLevel: number, write: (id: number, rgb: RGB) => void) {
  const paint = (color: (cell: VoronoiCell) => RGB | undefined) => {
    for (const cell of mesh.cells) {
      const rgb = color(cell)
      if (rgb) write(cell.id, rgb)
    }
  }
  switch (name) {
    case 'plates': {
      const palette = new Map<string, RGB>()
      for (const [id, color] of plateColors(mesh.cells)) palette.set(id, hexRgb(color))
      return paint(cell => cell.plate_id ? palette.get(cell.plate_id) : undefined)
    }
    case 'provinces': {
      const palette = new Map<string, RGB>()
      return paint(cell => {
        const id = cell.biogeographic_province
        if (!id) return
        if (!palette.has(id)) palette.set(id, hexRgb(PROVINCE_COLORS[palette.size % PROVINCE_COLORS.length]))
        return palette.get(id)
      })
    }
    case 'boundaries': return paint(boundaryColor)
    case 'domesticable': return paint(cell => domesticableColor(cell, seaLevel))
    case 'biomes': return paint(cell => {
      const hex = cell.biome && WHITTAKER_COLORS[cell.biome]
      return hex ? hexRgb(hex) : undefined
    })
    case 'soil': return paint(cell => {
      const hex = cell.soil_type && SOIL_COLORS[cell.soil_type]
      return hex ? hexRgb(hex) : undefined
    })
    case 'koppen': return paint(cell => {
      const kc = displayKoppenClass(cell, seaLevel)
      const hex = (kc && koppenClassColor(kc)) || (oceanCell(cell, seaLevel) && KOPPEN_COLORS.Ocean)
      return hex ? hexRgb(hex) : undefined
    })
    default: {
      const scale = scalarScale(name, false, mesh.cells, seaLevel)
      return paint(cell => {
        const value = scalarValue(name, cell, seaLevel)
        return Number.isFinite(value) ? scalarColor(scale, value) : undefined
      })
    }
  }
}

/**
 * Build the per-cell colour map for one month/field (shared by the
 * full-resolution baker and the timelapse strip baker).
 *
 * Reads the per-cell monthly value (cell index `i`, month `m` → `i·months + m`)
 * from the backend's compact MessagePack and maps it through a colour scale.
 * The same scale applies to land and ocean wherever input data are available.
 */
function buildScalarColors(
  monthly: MonthlyClimateData | null,
  month: number,
  field: ScalarLayer,
  cvtMesh: CVTMesh,
): Map<number, [number, number, number]> {
  const colors = new Map<number, [number, number, number]>()
  const values = scalarMonthValues(field, monthly)
  if (monthly && !values) return colors
  const scale = scalarScale(field, Boolean(monthly))

  for (let i = 0; i < cvtMesh.cells.length; i++) {
    const cell = cvtMesh.cells[i]
    const value = scalarValue(field, cell, 0, values, i * (monthly?.months ?? 0) + month, month)
    if (Number.isFinite(value)) colors.set(cell.id, scalarColor(scale, value))
  }
  return colors
}

/**
 * Bake a monthly temperature/precipitation/pressure layer at FULL resolution
 * (Phase 4 monthly display, pressure added by tech debt 24).
 */
export function bakeMonthlyLayer(
  monthly: MonthlyClimateData,
  month: number,
  field: ScalarLayer,
  cvtMesh: CVTMesh,
  cellIdMap: CellIdMap,
  width: number,
  height: number,
  flipHorizontal: boolean,
): THREE.DataTexture {
  const colors = buildScalarColors(monthly, month, field, cvtMesh)
  const buf = bakeCellLayer(colors, width, height, cellIdMap, flipHorizontal)
  return makeTexture(buf, width, height)
}

/** Bake the yearly vector magnitude through the same per-cell palette as the monthly layer. */
export function bakeAnnualWindSpeed(mesh: CVTMesh, cellIdMap: CellIdMap, width: number, height: number, flipHorizontal: boolean) {
  const colors = buildScalarColors(null, 0, 'windSpeed', mesh)
  return makeTexture(bakeCellLayer(colors, width, height, cellIdMap, flipHorizontal), width, height)
}

/** Bake one derived value per model cell on the same grid that supplies the monthly fields. */
export function bakeSeasonalLayer(values: Float32Array, field: ScalarLayer, mesh: CVTMesh, cellIdMap: CellIdMap,
  width: number, height: number, flipHorizontal: boolean) {
  const scale = scalarScale(field, false)
  const colors = new Map<number, [number, number, number]>()
  mesh.cells.forEach((cell, index) => {
    if (Number.isFinite(values[index])) colors.set(cell.id, scalarColor(scale, values[index]))
  })
  return makeTexture(bakeCellLayer(colors, width, height, cellIdMap, flipHorizontal), width, height)
}

/**
 * Bake the UCC classification thematic layer (UCC-01 step 4a, profile v0).
 *
 * Reads the per-cell classification codes from `climate_yearly.msgpack`
 * (`ucc_thermal` / `ucc_supply`, 255 = supply axis not applicable) and colours
 * each cell with the shared UCC palette — class *definitions* live in the
 * backend export (`classify_v0`), so the frontend never re-classifies and the
 * thresholds stay world-independent by construction.  Modifiers
 * (continental / water_stress) are not baked into the colour; they show in
 * the cell panel.  Older exports without the classification fields degrade to
 * a fully transparent texture.
 */
export function bakeUccLayer(
  yearly: YearlyClimateData,
  cvtMesh: CVTMesh,
  cellIdMap: CellIdMap,
  width: number,
  height: number,
  flipHorizontal: boolean,
): THREE.DataTexture {
  const colors: CellColors = new Map()
  paintUcc(yearly, cvtMesh, (id, rgb) => colors.set(id, rgb))
  const buf = bakeCellLayer(colors, width, height, cellIdMap, flipHorizontal)
  return makeTexture(buf, width, height, { nearestMag: true })
}

export function paintUcc(yearly: YearlyClimateData, cvtMesh: CVTMesh, write: (id: number, rgb: RGB) => void) {
  const { uccThermal, uccSupply, thermalBands, supplyBands } = yearly
  if (!uccThermal || !uccSupply || !thermalBands || !supplyBands) return
  for (let i = 0; i < cvtMesh.cells.length && i < uccThermal.length; i++) {
    const thermal = thermalBands[uccThermal[i]]
    const supplyCode = uccSupply[i]
    const supply = supplyCode === 255 ? null : supplyBands[supplyCode]
    if (thermal == null || (supplyCode !== 255 && supply == null)) continue
    // No supply grade: ocean cells use the bare-thermal ocean blues; land cells
    // (ice caps out of the demand model's domain, no-positive-demand, …) use the
    // neutral `<thermal>/na` land tints — never the ocean colour.
    const cell = cvtMesh.cells[i]
    const isOcean = cell.water_class != null ? cell.water_class === 'ocean' : cell.elevation < 0
    const hex = uccClassColor(thermal, supply, isOcean)
    if (hex == null) continue
    write(cell.id, hexRgb(hex))
  }
}

/** Pack only terrain fields. Sending the object mesh would clone every
 * polygon and climate record on the rendering thread. */
function terrainJob(inp: BakeInputs): TerrainJob {
  const { width, height, elevMinM, elevMaxM, seaLevel, flipHorizontal, waterDepthFactor } = inp
  const common = { width, height, elevMinM, elevMaxM, seaLevel, flipHorizontal, waterDepthFactor }
  if (rasterTerrain(inp)) return { ...common, elevation: inp.elevation }
  const cells = inp.cvtMesh!.cells
  const ids = new Uint32Array(cells.length)
  const heights = new Float64Array(cells.length)
  const ocean = new Uint8Array(cells.length)
  const land = new Uint8Array(cells.length)
  const lakes = new Uint8Array(cells.length)
  for (let i = 0; i < cells.length; i++) {
    const c = cells[i]
    ids[i] = c.id
    heights[i] = c.elevation
    ocean[i] = Number(oceanCell(c, seaLevel))
    land[i] = Number(c.water_class != null ? c.water_class === 'land' : c.elevation >= seaLevel)
    if (inlandLake(c) && !ocean[i]) lakes[i] = c.temperature_C != null && c.temperature_C < 0 ? 2 : 1
  }
  const meshWidth = inp.meshWidth ?? width
  const useRaster = inp.elevation.length === width * height && (!inp.lowMemory || width <= meshWidth)
  return {
    ...common, elevation: useRaster ? inp.elevation : new Float32Array(0),
    mesh: { ids, heights, ocean, land, lakes, width: meshWidth, height: inp.meshHeight ?? height, cellIdMap: inp.cellIdMap! },
  }
}

function baseTextures(buffers: TerrainBuffers): BaseTextures {
  const { terrainBuf, terrainWithCoastBuf, landseaBuf, coastBuf, terrainWidth, terrainHeight, coastWidth, coastHeight } = buffers
  // The 2K EPS composite can be smaller than the coastline mask. Filter the
  // mask before compositing so narrow edges contribute to each covered pixel.
  const coastlines = makeTexture(coastBuf, coastWidth, coastHeight, { mipmaps: true, nearestMag: true })
  coastlines.userData.dualCoast = buffers.dualCoast
  coastlines.wrapS = THREE.RepeatWrapping
  return {
    terrainThematic: makeTexture(terrainBuf, terrainWidth, terrainHeight),
    terrainWithCoastlines: makeTexture(terrainWithCoastBuf, terrainWidth, terrainHeight, { mipmaps: true }),
    landseaThematic: makeTexture(landseaBuf, terrainWidth, terrainHeight, { nearestMag: true }),
    coastlines,
  }
}

/** Precompute the two common overlays one at a time. A user selection takes
 * precedence over an unfinished preview and retains its texture identity. */
export function warmClimate(inputs: BakeInputs, renderer: THREE.WebGLRenderer) {
  const { cvtMesh, cellIdMap, flipHorizontal, seaLevel } = inputs
  if (inputs.lowMemory || !cvtMesh?.cells.length || !cellIdMap || !baseReady(inputs)) return
  const width = inputs.meshWidth ?? inputs.width
  const height = inputs.meshHeight ?? inputs.height
  const queue: ('temperature' | 'precipitation')[] = ['temperature', 'precipitation']
  let worker: Worker | undefined
  let cancelled = false
  const idle = typeof window.requestIdleCallback === 'function'
  let timer: number
  function schedule() {
    timer = idle ? window.requestIdleCallback(run, { timeout: 4000 }) : window.setTimeout(run, 1000)
  }
  function run() {
    const name = queue.shift()
    if (!name || cancelled || !baseReady(inputs)) {
      worker?.terminate()
      return
    }
    function upload(texture: THREE.DataTexture | null) {
      if (texture) renderer.initTexture(texture)
      if (queue.length) schedule()
      else worker?.terminate()
    }
    const cached = overlayCache.get(name)
    if (cached !== undefined) return upload(cached)
    const cells = cvtMesh!.cells
    const ids = new Uint32Array(cells.length)
    const values = new Float64Array(cells.length)
    const scale = scalarScale(name, false, cells, seaLevel)
    for (let i = 0; i < cells.length; i++) {
      ids[i] = cells[i].id
      values[i] = scalarValue(name, cells[i], seaLevel)
    }
    try {
      worker ??= createBakeWorker()
      worker.onerror = () => worker?.terminate()
      worker.onmessage = (event: MessageEvent<Uint8Array | null>) => {
        if (cancelled || !baseReady(inputs)) return worker?.terminate()
        if (!overlayCache.has(name)) {
          overlayCache.set(name, event.data ? makeTexture(event.data, width, height) : null)
        }
        upload(overlayCache.get(name)!)
      }
      worker.postMessage({ ids, values, scale, width, height, cellIdMap, flipHorizontal }, [ids.buffer, values.buffer])
    } catch {
      // Optional warm-up. The interactive path can still bake on demand.
      worker?.terminate()
    }
  }
  schedule()
  return () => {
    cancelled = true
    worker?.terminate()
    if (idle) window.cancelIdleCallback(timer)
    else window.clearTimeout(timer)
  }
}
