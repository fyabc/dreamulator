import type { MapMetadata } from './types'

/** Data behind the terrain and land/sea bakes: a pixel raster or the CVT mesh. */
export type TerrainSource = 'raster' | 'mesh'

/** Where the terrain elevation picture comes from, as offered by the layer source menu. */
export type BaseSource = 'truth' | 'raster' | 'mesh' | 'auto' | 'preview' | 'native'

/** A decoded elevation raster: values normalised to [0, 1] between minM and maxM. */
export interface ElevationRaster {
  data: Float32Array
  width: number
  height: number
  minM: number
  maxM: number
}

export function hasOriginalTerrain(meta: MapMetadata | undefined) {
  return Boolean(meta?.elevation_import || meta?.pipeline_version === 'etopo1-import')
}

/** The truth raster when the browser can read it: a uint16 raster with a linear scale. */
export function truthRasterMeta(meta: MapMetadata | undefined): { width: number; height: number; minM: number; maxM: number } | null {
  const truth = meta?.truth
  const encoding = truth?.encoding
  const { width, height } = truth ?? {}
  if (!truth || !encoding || encoding.dtype !== 'uint16' || width == null || height == null ||
    !(width > 0) || width !== 2 * height || typeof encoding.offset_m !== 'number' ||
    typeof encoding.scale_m !== 'number' || !(encoding.scale_m > 0)) return null
  return { width, height, minM: encoding.offset_m, maxM: encoding.offset_m + 65535 * encoding.scale_m }
}

/** Terrain elevation sources the viewer can offer, in menu order (model grid first). */
export function terrainSourceOptions(meta: MapMetadata | undefined, hasMesh: boolean, hasRaster: boolean,
  truthOffered = false): BaseSource[] {
  const options: BaseSource[] = []
  if (hasMesh) options.push('mesh')
  if (hasOriginalTerrain(meta) && hasRaster) options.push('raster')
  if (truthOffered && truthRasterMeta(meta)) options.push('truth')
  return options
}

/** The source a request resolves to.  A request the world cannot satisfy
 *  falls back to the default: the imported heightmap when it is the terrain
 *  authority, else the model mesh. */
export function terrainSourceFor(options: readonly BaseSource[], meta: MapMetadata | undefined,
  requested: string | null): BaseSource {
  if (requested && (options as readonly string[]).includes(requested)) return requested as BaseSource
  if (options.includes('raster') && hasOriginalTerrain(meta)) return 'raster'
  return options.includes('mesh') ? 'mesh' : 'raster'
}

/** Data behind the terrain and land/sea bakes.  The display and truth sources
 *  only replace the terrain picture; the bakes keep the world's default base. */
export function terrainBaseFor(source: BaseSource, meta: MapMetadata | undefined, hasMesh: boolean): TerrainSource {
  if (source === 'mesh') return 'mesh'
  if (source === 'raster') return 'raster'
  return hasMesh && !hasOriginalTerrain(meta) ? 'mesh' : 'raster'
}

/** Short resolution name of a 2:1 raster: 4096 wide reads as "4K". */
export function rasterTier(width: number): string {
  return width >= 2048 && width % 1024 === 0 ? `${width / 1024}K` : String(width)
}

/** Bake canvas for smoothed climate layers.  Unlike terrain-derived pictures
 *  these come from sparse model cells, so imported worlds (which cap their
 *  terrain texture at the native heightmap width) still bake at the desktop
 *  4K budget (2048 on phones); the aspect ratio follows the mesh texture. */
export function climateTextureDimensions(
  meshSize: { width: number; height: number }, desktopLayout: boolean, maxTextureSize: number,
): { width: number; height: number } {
  const cap = desktopLayout ? Math.min(4096, maxTextureSize) : 2048
  const ratio = meshSize.width > 0 ? meshSize.height / meshSize.width : 0.5
  let width = Math.max(1, cap)
  let height = Math.max(1, Math.round(width * ratio))
  if (height > 2048) {
    height = 2048
    width = Math.max(1, Math.round(height / ratio))
  }
  return { width, height }
}

/** Bake canvas for generated worlds. The exchange raster width is a climate/data
 *  product budget, not a viewing budget: tying bakes to it made every layer of a
 *  1536-wide-exchange world render at 1536 and read as blur. Generated worlds bake
 *  at 4K (device caps apply in the callers); imported worlds keep their native
 *  resolution capped at 2K. */
const GENERATED_BAKE_WIDTH = 4096

export function meshTextureDimensions(meta: MapMetadata | null | undefined) {
  const imported = Boolean(meta?.elevation_import)
  const width = imported ? (meta?.width ?? 2048) : GENERATED_BAKE_WIDTH
  const height = imported ? (meta?.height ?? 1024) : GENERATED_BAKE_WIDTH / 2
  const scale = imported ? Math.min(1, 2048 / width, 1024 / height) : 1
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) }
}

/**
 * Ground distance between two neighbouring rows of an equirectangular raster.
 * It mirrors the backend's `raster_row_spacing_km`, the scale a region pack
 * records for a selection cut from the truth raster.
 */
export function rasterRowSpacingKm(width: number, height: number, radiusKm: number) {
  return Math.PI * radiusKm * Math.max(2 / width, 1 / height)
}

export function importedRasterSpacingKm(meta: MapMetadata, width: number, height: number, radiusKm: number) {
  const provenance = meta.elevation_import
  if (!provenance || provenance.was_resampled || width !== 2 * height || height < 2 ||
    provenance.source_resolution[0] !== width || provenance.source_resolution[1] !== height ||
    provenance.output_resolution[0] !== width || provenance.output_resolution[1] !== height) return null
  return Math.PI * radiusKm / height
}
