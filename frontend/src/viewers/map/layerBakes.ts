/**
 * layerBakes — CPU bake of per-layer textures (Step 3 of the layer refactor,
 * see docs/design/pipelines/map/map-system.md).
 *
 * Each layer KIND is baked into its own DataTexture, keyed only by DATA
 * dependencies (elevation, mesh, cell-id map, sizing) — never by opacity.
 * Opacity is applied later on the GPU (useGPUTerrain's composite pass), so
 * slider drags cost a uniform update instead of a re-bake.
 *
 * Textures baked:
 *  - terrain   (full res, opaque base canvas: hypsometric LUT + water-depth
 *               darkening + coastline)
 *  - landsea   (full res, opaque base canvas: binary land/sea + coastline)
 *  - koppen    (half res, per-cell thematic colour, alpha=0 where no data)
 *  - plates    (half res, per-cell fill colour)
 *  - boundaries(half res, per-cell feature colour)
 *
 * Cell layers bake at FULL resolution: cells are ~76 km across (~8 px at
 * 4096-wide full res).  Previously half-res (~4 px/cell) was visually
 * lossless at normal zoom but produced visible pixel blocks at high zoom;
 * full-res doubles the pixel density per cell at ~4× GPU memory / bake time.
 */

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
  PLATE_COLORS,
  KOPPEN_COLORS,
  uccClassColor,
  WHITTAKER_COLORS,
  SOIL_COLORS,
} from './utils/colorScales'
import { makeTerrainColor } from './utils/terrainColor'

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

/** Closed inland-lake colour — light cyan, distinct from the deep ocean blue. */
const LAKE_COLOR: [number, number, number] = hexRgb('#67e6dc')

/** Frozen-lake colour — pale grey-blue for lakes whose mean annual land
 *  temperature is below 0 °C (same criterion as the engine's seasonal-lake
 *  freeze clamp), visually distinct from liquid lakes. */
const FROZEN_LAKE_COLOR: [number, number, number] = [200, 225, 235]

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

/** Cache finished textures. Only compute colours for layers actually requested. */
export function getLayerTextures(inputs: BakeInputs, needed: ReadonlySet<OverlayName> = ALL_OVERLAYS): LayerTextures {
  const raster = rasterTerrain(inputs)
  // A mesh can arrive seconds before its ID raster. Both interim views
  // sample the same elevation image, so keep that base until the real switch.
  const sameRaster = bakeCache && sameRasterInputs(bakeCache.inputs, inputs)
  const sameMesh = bakeCache && sameMeshInputs(bakeCache.inputs, inputs)
  if (!sameRaster || !sameMesh) {
    for (const texture of overlayCache.values()) texture?.dispose()
    overlayCache.clear()
  }
  if (!bakeCache || !sameRaster || bakeCache.raster !== raster || (!raster && !sameMesh)) {
    mark('layer-bake-start')
    if (bakeCache) disposeBase(bakeCache.textures)
    bakeCache = { inputs, raster, textures: bakeBase(inputs, raster) }
    mark('layer-bake-end')
  } else {
    bakeCache.inputs = inputs
  }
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

/** Row-flip (always; texture flipY=false convention) + optional column flip. */
function flipBuffer(buf: Uint8Array, width: number, height: number, flipHorizontal: boolean): Uint8Array {
  const out = new Uint8Array(buf.length)
  if (flipHorizontal) {
    // Flipping both axes reverses the sequence of whole RGBA pixels.
    const src = new Uint32Array(buf.buffer, buf.byteOffset, width * height)
    const dst = new Uint32Array(out.buffer)
    for (let i = 0; i < src.length; i++) dst[src.length - 1 - i] = src[i]
  } else {
    const stride = width * 4
    for (let y = 0; y < height; y++) {
      out.set(buf.subarray(y * stride, (y + 1) * stride), (height - 1 - y) * stride)
    }
  }
  return out
}

interface MakeTextureOpts {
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

function oceanCell(cell: VoronoiCell, seaLevel: number): boolean {
  return cell.water_class != null ? cell.water_class === 'ocean' : cell.elevation < seaLevel
}

function terrainColors(mesh: CVTMesh, inp: BakeInputs) {
  const terrainThematic: CellColors = new Map()
  const landseaThematic: CellColors = new Map()
  const color = makeTerrainColor(inp.elevMinM, inp.elevMaxM, inp.seaLevel, inp.waterDepthFactor)
  for (const cell of mesh.cells) {
    const ocean = oceanCell(cell, inp.seaLevel)
    // Closed seas promoted to ocean retain the ocean colour. Only inland
    // lakes use the liquid/frozen tint on both bases.
    if (cell.is_lake && !ocean) {
      const tint = cell.temperature_C != null && cell.temperature_C < 0 ? FROZEN_LAKE_COLOR : LAKE_COLOR
      terrainThematic.set(cell.id, tint)
      landseaThematic.set(cell.id, tint)
    } else {
      terrainThematic.set(cell.id, color(cell.elevation, ocean))
      landseaThematic.set(cell.id, ocean ? [21, 101, 192] : [76, 175, 80])
    }
  }
  return { terrainThematic, landseaThematic }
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
  const paint = (color: (cell: VoronoiCell) => RGB | undefined) => {
    for (const cell of mesh.cells) {
      const rgb = color(cell)
      if (rgb) colors.set(cell.id, rgb)
    }
    return colors
  }
  switch (name) {
    case 'plates':
    case 'provinces': {
      // Assign colours in order of first appearance, independently per layer.
      const palette = new Map<string, RGB>()
      return paint(cell => {
        const id = name === 'plates' ? cell.plate_id : cell.biogeographic_province
        if (!id) return
        if (!palette.has(id)) palette.set(id, hexRgb(PLATE_COLORS[palette.size % PLATE_COLORS.length]))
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
 * Coastline mask at FULL resolution — pixel-level detection (same algorithm
 * as the original computeCoastMask).  Two adjacent pixels that belong to
 * DIFFERENT cells where one is land and the other ocean → both pixels are
 * coastline.
 */
function bakeCoastlineMask(
  width: number,
  height: number,
  cvtMesh: CVTMesh,
  cellIdMap: CellIdMap,
  seaLevel: number,
  flipHorizontal: boolean,
): Uint8Array {
  const buf = new Uint8Array(width * height * 4)

  const cellLand = new Map<number, boolean>()
  for (const cell of cvtMesh.cells) {
    cellLand.set(cell.id, cell.water_class != null ? cell.water_class === 'land' : cell.elevation >= seaLevel)
  }

  for (let y = 0; y < height; y++) {
    const srcRow = y * width
    for (let x = 0; x < width; x++) {
      const cid = cellIdMap[srcRow + x]
      if (cid == null) continue
      const isLand = cellLand.get(cid)
      if (isLand == null) continue

      // Right neighbour
      if (x + 1 < width) {
        const nCid = cellIdMap[srcRow + (x + 1)]
        if (nCid != null && nCid !== cid) {
          const nLand = cellLand.get(nCid)
          if (nLand != null && isLand !== nLand) {
            const pi = (y * width + x) * 4
            buf[pi] = 20; buf[pi + 1] = 20; buf[pi + 2] = 20; buf[pi + 3] = 255
            const ni = (y * width + x + 1) * 4
            buf[ni] = 20; buf[ni + 1] = 20; buf[ni + 2] = 20; buf[ni + 3] = 255
          }
        }
      }
      // Bottom neighbour
      if (y + 1 < height) {
        const nextRow = (y + 1) * width
        const nCid = cellIdMap[nextRow + x]
        if (nCid != null && nCid !== cid) {
          const nLand = cellLand.get(nCid)
          if (nLand != null && isLand !== nLand) {
            const pi = (y * width + x) * 4
            buf[pi] = 20; buf[pi + 1] = 20; buf[pi + 2] = 20; buf[pi + 3] = 255
            const ni = ((y + 1) * width + x) * 4
            buf[ni] = 20; buf[ni + 1] = 20; buf[ni + 2] = 20; buf[ni + 3] = 255
          }
        }
      }
    }
  }

  return flipBuffer(buf, width, height, flipHorizontal)
}

/**
 * Bake a per-cell layer at FULL resolution (alpha=0 where no cell colour).
 * Samples every pixel of the full-res cell-id map.
 */
/**
 * Terrain, land/sea and coastline layers straight from the elevation raster.
 * Land follows the import contract: height above the sea level.
 */
function bakeRasterTerrain(inp: BakeInputs): { terrain: Uint8Array; landsea: Uint8Array; coast: Uint8Array } {
  const { elevation, width, height, elevMinM, elevMaxM, seaLevel, waterDepthFactor, flipHorizontal } = inp
  const n = width * height
  const terrain = new Uint8Array(n * 4)
  const landsea = new Uint8Array(n * 4)
  const coast = new Uint8Array(n * 4)
  const land = new Uint8Array(n)
  const span = elevMaxM - elevMinM
  const color = makeTerrainColor(elevMinM, elevMaxM, seaLevel, waterDepthFactor)
  for (let i = 0; i < n; i++) {
    const m = elevMinM + elevation[i] * span
    const isLand = m > seaLevel
    land[i] = isLand ? 1 : 0
    const c = color(m, !isLand)
    terrain[i * 4] = c[0]; terrain[i * 4 + 1] = c[1]; terrain[i * 4 + 2] = c[2]; terrain[i * 4 + 3] = 255
    const ls = isLand ? [76, 175, 80] : [21, 101, 192]
    landsea[i * 4] = ls[0]; landsea[i * 4 + 1] = ls[1]; landsea[i * 4 + 2] = ls[2]; landsea[i * 4 + 3] = 255
  }
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x
      if (!land[i]) continue
      const left = y * width + ((x - 1 + width) % width)
      const right = y * width + ((x + 1) % width)
      const edge = !land[left] || !land[right] || (y > 0 && !land[i - width]) || (y < height - 1 && !land[i + width])
      if (edge) {
        coast[i * 4] = 20; coast[i * 4 + 1] = 20; coast[i * 4 + 2] = 20; coast[i * 4 + 3] = 255
      }
    }
  }
  return {
    terrain: flipBuffer(terrain, width, height, flipHorizontal),
    landsea: flipBuffer(landsea, width, height, flipHorizontal),
    coast: flipBuffer(coast, width, height, flipHorizontal),
  }
}

/** Land mask straight from the elevation raster (height above sea level). */
function rasterLandMask(inp: BakeInputs): Uint8Array {
  const { elevation, width, height, elevMinM, elevMaxM, seaLevel } = inp
  const span = elevMaxM - elevMinM
  const land = new Uint8Array(width * height)
  for (let i = 0; i < land.length; i++) land[i] = elevMinM + elevation[i] * span > seaLevel ? 1 : 0
  return land
}

/** Full-resolution coastline from the elevation raster: land pixels with an
 *  ocean neighbour (longitude wraps). Finer and continuous where a mesh's
 *  cell-boundary mask is only one cell wide. */
function bakeRasterCoastMask(inp: BakeInputs): Uint8Array {
  const { width, height, flipHorizontal } = inp
  const land = rasterLandMask(inp)
  const coast = new Uint8Array(width * height * 4)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x
      if (!land[i]) continue
      const left = y * width + ((x - 1 + width) % width)
      const right = y * width + ((x + 1) % width)
      const edge = !land[left] || !land[right] || (y > 0 && !land[i - width]) ||
        (y < height - 1 && !land[i + width])
      if (edge) {
        coast[i * 4] = 20; coast[i * 4 + 1] = 20; coast[i * 4 + 2] = 20; coast[i * 4 + 3] = 255
      }
    }
  }
  return flipBuffer(coast, width, height, flipHorizontal)
}

/** Any-hit downsample of a coastline mask (keeps the line continuous when a
 *  high-resolution raster is merged into a coarser mesh texture). */
function downsampleCoast(mask: Uint8Array, width: number, height: number,
  targetWidth: number, targetHeight: number): Uint8Array {
  const out = new Uint8Array(targetWidth * targetHeight * 4)
  const stepX = width / targetWidth
  const stepY = height / targetHeight
  for (let y = 0; y < targetHeight; y++) {
    const y0 = Math.floor(y * stepY)
    const y1 = Math.min(height - 1, Math.ceil((y + 1) * stepY) - 1)
    for (let x = 0; x < targetWidth; x++) {
      const x0 = Math.floor(x * stepX)
      const x1 = Math.min(width - 1, Math.ceil((x + 1) * stepX) - 1)
      let hit = false
      for (let sy = y0; sy <= y1 && !hit; sy++) {
        for (let sx = x0; sx <= x1; sx++) {
          if (mask[(sy * width + sx) * 4 + 3]) { hit = true; break }
        }
      }
      if (hit) {
        const i = (y * targetWidth + x) * 4
        out[i] = 20; out[i + 1] = 20; out[i + 2] = 20; out[i + 3] = 255
      }
    }
  }
  return out
}

function bakeCellLayer(
  colors: Map<number, [number, number, number]>,
  width: number,
  height: number,
  cellIdMap: CellIdMap,
  flipHorizontal: boolean,
): Uint8Array {
  // Write one native RGBA word per output pixel. A dense lookup handles
  // canonical cell IDs. Sparse external IDs must not size the allocation.
  const lookup = new Uint32Array(colors.size)
  const sparse = new Map<number, number>()
  const rgba = new Uint8Array(4)
  const word = new Uint32Array(rgba.buffer)
  rgba[3] = 255
  for (const [id, color] of colors) {
    rgba[0] = color[0]
    rgba[1] = color[1]
    rgba[2] = color[2]
    if (id < lookup.length) lookup[id] = word[0]
    else sparse.set(id, word[0])
  }
  const out = new Uint32Array(width * height)
  const step = flipHorizontal ? -1 : 1
  for (let y = 0; y < height; y++) {
    let dest = (height - 1 - y) * width + (flipHorizontal ? width - 1 : 0)
    for (let i = y * width; i < (y + 1) * width; i++, dest += step) {
      const id = cellIdMap[i]
      out[dest] = id < lookup.length ? lookup[id] : (sparse.get(id) ?? 0)
    }
  }
  return new Uint8Array(out.buffer)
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
  const { uccThermal, uccSupply, thermalBands, supplyBands } = yearly
  if (!uccThermal || !uccSupply || !thermalBands || !supplyBands) {
    const empty = new Uint8Array(width * height * 4)
    return makeTexture(empty, width, height)
  }
  const colors = new Map<number, [number, number, number]>()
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
    colors.set(cell.id, hexRgb(hex))
  }
  const buf = bakeCellLayer(colors, width, height, cellIdMap, flipHorizontal)
  return makeTexture(buf, width, height, { nearestMag: true })
}

function bakeBase(inp: BakeInputs, raster: boolean): BaseTextures {
  const { meshWidth: meshWidthRaw = inp.width, meshHeight: meshHeightRaw = inp.height,
    cvtMesh, cellIdMap, flipHorizontal } = inp
  const meshWidth = meshWidthRaw
  const meshHeight = meshHeightRaw
  let terrainBuf: Uint8Array
  let landseaBuf: Uint8Array
  let coastBuf: Uint8Array
  let mergeCoast: Uint8Array
  let terrainWidth = 1
  let terrainHeight = 1
  let coastWidth = 1
  let coastHeight = 1

  if (!raster && cvtMesh && cellIdMap) {
    const palettes = terrainColors(cvtMesh, inp)
    terrainBuf = bakeCellLayer(palettes.terrainThematic, meshWidth, meshHeight, cellIdMap, flipHorizontal)
    landseaBuf = bakeCellLayer(palettes.landseaThematic, meshWidth, meshHeight, cellIdMap, flipHorizontal)
    coastBuf = bakeCoastlineMask(meshWidth, meshHeight, cvtMesh, cellIdMap, inp.seaLevel, flipHorizontal)
    terrainWidth = meshWidth
    terrainHeight = meshHeight
    coastWidth = meshWidth
    coastHeight = meshHeight
    mergeCoast = coastBuf
    if (!inp.lowMemory && inp.elevation.length === inp.width * inp.height && inp.width > meshWidth) {
      // Mesh colours stay per-cell, but the coastline reads the elevation
      // raster: a cell-boundary mask is one cell wide and reads as dashes.
      coastBuf = bakeRasterCoastMask(inp)
      coastWidth = inp.width
      coastHeight = inp.height
      mergeCoast = downsampleCoast(coastBuf, inp.width, inp.height, meshWidth, meshHeight)
    }
  } else {
    const rasterTerrain = bakeRasterTerrain(inp)
    terrainBuf = rasterTerrain.terrain
    landseaBuf = rasterTerrain.landsea
    coastBuf = rasterTerrain.coast
    mergeCoast = rasterTerrain.coast
    terrainWidth = inp.width
    terrainHeight = inp.height
    coastWidth = inp.width
    coastHeight = inp.height
  }

  const terrainWithCoastBuf = mergeFeature(terrainBuf, mergeCoast, 1.0)
  // The 2K EPS composite can be smaller than the coastline mask. Filter the
  // mask before compositing so narrow edges contribute to each covered pixel.
  const coastlines = makeTexture(coastBuf, coastWidth, coastHeight, { mipmaps: true, nearestMag: true })
  coastlines.wrapS = THREE.RepeatWrapping
  return {
    terrainThematic: makeTexture(terrainBuf, terrainWidth, terrainHeight),
    terrainWithCoastlines: makeTexture(terrainWithCoastBuf, terrainWidth, terrainHeight, { mipmaps: true }),
    landseaThematic: makeTexture(landseaBuf, terrainWidth, terrainHeight, { nearestMag: true }),
    coastlines,
  }
}

function mergeFeature(base: Uint8Array, feature: Uint8Array, opacity: number): Uint8Array {
  const out = new Uint8Array(base.length)
  for (let i = 0; i < base.length; i += 4) {
    const fa = (feature[i + 3] / 255) * opacity
    if (fa > 0.001) {
      out[i] = Math.round(base[i] * (1 - fa) + feature[i] * fa)
      out[i + 1] = Math.round(base[i + 1] * (1 - fa) + feature[i + 1] * fa)
      out[i + 2] = Math.round(base[i + 2] * (1 - fa) + feature[i + 2] * fa)
    } else {
      out[i] = base[i]
      out[i + 1] = base[i + 1]
      out[i + 2] = base[i + 2]
    }
    out[i + 3] = 255
  }
  return out
}
