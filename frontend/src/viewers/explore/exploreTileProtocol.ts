/**
 * Message contract between the explore view (Cesium providers) and the explore
 * tile worker. Both sides import these types so the job shape has one source.
 */

import type { FlightSource } from './flightSurface'
import type { PaletteTables } from '../map/surfaceComposer'
import type { NativeManifest } from '../../td-core/nativeSurface'
import type { BrowserRepositoryTile } from '../packs/browserRefinementTiles'

export const TERRAIN_TILE_SAMPLES = 65
export const IMAGERY_TILE_PX = 256

// Nine little-endian Float64 values (heights, bounding sphere and horizon)
// and a Uint32 vertex count. The remaining bytes after normals are the mask.
export const MESH_HEADER_BYTES = 9 * Float64Array.BYTES_PER_ELEMENT + Uint32Array.BYTES_PER_ELEMENT

export function meshArrays(buffer: ArrayBuffer, vertexCount: number) {
  const quantizedVertices = new Uint16Array(buffer, MESH_HEADER_BYTES, vertexCount * 3)
  const encodedNormals = new Uint8Array(buffer, MESH_HEADER_BYTES + quantizedVertices.byteLength, vertexCount * 2)
  const waterMask = new Uint8Array(buffer, encodedNormals.byteOffset + encodedNormals.byteLength)
  return { quantizedVertices, encodedNormals, waterMask }
}

export interface ExploreRefinementSources {
  flights?: FlightSource[]
  browserTiles: BrowserRepositoryTile[]
  preferBrowser: boolean
  native?: { manifest: NativeManifest; url: string; revision: string }
}

export interface ExploreCellChannels {
  ids: Uint32Array
  elevation: Float32Array
  land: Uint8Array
  lake: Uint8Array
  ice: Float32Array
  biome: string[]
  /** Per-cell mean annual air temperature (°C) at cell elevation; NaN when
   *  the world has no climate layer. Drives the explorer snowline. */
  temperature: Float32Array
  /** Per-cell annual precipitation (mm); NaN when absent. */
  precipitation: Float32Array
}

export interface ExploreInitMessage {
  type: 'init'
  /** World, branch and active refinement source revisions. */
  cacheScope?: string
  exchangeBlob: Blob
  /** Exchange PNG scale (map elevation range). */
  elevMinM: number
  elevMaxM: number
  seaLevelM: number
  radiusKm: number
  cellIdMap: Uint32Array
  cellMapWidth: number
  cellMapHeight: number
  cells: ExploreCellChannels
  tables: PaletteTables
  /** Refinement-repository window endpoint, or null in static mode. */
  repoUrl: string | null
  /** Repository status endpoint (coverage boxes), or null in static mode. */
  statusUrl: string | null
  sources: ExploreRefinementSources
  tier: string
}

// Film imagery matches the land sampling lattice of this level across parents.
export const FILM_COAST_LEVEL = 6

export interface ExploreTileMessage {
  type: 'heights' | 'imagery' | 'terrainMesh'
  id: number
  x: number
  y: number
  level: number
  /** Tile rectangle in radians, Cesium convention (row 0 = north). */
  west: number
  south: number
  east: number
  north: number
  width: number
  height: number
  /** Coarse-only probe (skip refinement-repository windows); used for the
   *  overhead warm-up, where no landing surface is required). */
  noRefine?: boolean
  /** Match the orbital land mask to the finer imagery grid during recording. */
  filmCoast?: boolean
  /** Wait for refinement windows (camera landing sampling) instead of
   *  returning cached/coarse data immediately while windows stream in. */
  waitRefine?: boolean
}

export type ExploreRectangle = Pick<ExploreTileMessage, 'west' | 'east' | 'south' | 'north'>

export type ExploreWorkerRequest =
  | ExploreInitMessage
  | ExploreTileMessage
  /** City foundation samples (interleaved lon, lat in degrees) inside a radian rectangle. */
  | ({ type: 'cityHeights'; id: number; points: Float64Array } & ExploreRectangle)
  | { type: 'truth'; blob: Blob; minM: number; maxM: number }
  | { type: 'prefetch'; lat: number; lon: number; spanKm: number }
  | { type: 'tables'; tables: PaletteTables }
  | { type: 'stats'; id: number }
  /** Refined land/water classification at one point for the place-info panel. */
  | ({ type: 'probe'; id: number } & ExplorePlaceProbeJob)
  /** Deterministic tree scatter around (lat, lon); answers with a `vegetation`
   *  result: 10 floats per tree = lonDeg, latDeg, anchoredHeightM, spriteSizeM,
   *  kind, tint (-1..1), terrain gE, terrain gN (dimensionless dh/dEast and
   *  dh/dNorth), groundH (m), snowy (0/1, climate snow at the tree point).
   *  Kinds 0-4 are CommonTree_1..5 (broadleaf), 5-9 are Pine_1..5 (conifer),
   *  and 10/11 are far broadleaf/conifer clusters. */
  | ({ type: 'vegetation'; id: number } & VegetationScatterJob)
  /** Deterministic near-camera ground cover (grass, bushes/ferns/flowers,
   *  rocks); answers with a `cover` result using the same 10-float record
   *  layout, kinds `GROUND_COVER_KIND_BASE + model` (20-33). */
  | ({ type: 'cover'; id: number } & CoverScatterJob)

/** Record stride (floats) shared by vegetation and ground-cover scatter. */
export const VEGETATION_STRIDE = 10
/** Ground-cover records use kinds from this offset upward; kinds below are
 *  trees/clusters. Cover kinds 20-33 map to groundCoverSprites model indices. */
export const GROUND_COVER_KIND_BASE = 20

export interface VegetationScatterJob {
  lat: number
  lon: number
  /** Full-density forest radius (km): every 15 m world cell is a candidate. */
  fullRadiusKm?: number
  /** Mid impostor radius (km): density thins linearly as fullRadius/d beyond
   *  fullRadius (about 0.17-0.33 of full density at this radius). */
  midRadiusKm?: number
  /** Far cluster radius (km): coarse-grid cluster billboards in the outer band. */
  farRadiusKm?: number
}

export interface CoverScatterJob {
  lat: number
  lon: number
  /** Scatter disk radius around the camera ground point (km). */
  radiusKm?: number
}

export interface ExplorePlaceProbeJob {
  lat: number
  lon: number
  waitRefine?: boolean
}

/** Result of the worker point probe (raw DEM height relative to the datum,
 *  whether a refinement window supplied it, and local water where available). */
export interface ExplorePlaceProbe {
  river?: {width:number; flow:number; seasonal:boolean}
  heightM: number
  refined: boolean
  ocean?: boolean
  lake: boolean
  seaLevelM: number
}

export interface ExploreTileStats {
  terrainTiles: number
  imageryTiles: number
  refinedTiles: number
  refinedFetches: number
  refinedFetchMs: number
  imageryMs: number
  terrainMs: number
  truthDecodeMs: number
  exchangeDecodeMs: number
  repoAvailable: boolean
  truthReady: boolean
}

export type ExploreWorkerReply =
  | { type: 'flight'; digest: string; loaded: boolean; scale?: number }
  | { type: 'ready'; stats: ExploreTileStats }
  | { type: 'truthReady'; stats: ExploreTileStats }
  | { type: 'repoWindow'; stats: ExploreTileStats }
  | { type: 'stats'; stats: ExploreTileStats }
  | { type: 'result'; id: number; kind: 'cityHeights' | 'heights' | 'imagery' | 'terrainMesh' | 'vegetation' | 'cover' | 'probe'; buffer: ArrayBuffer }
  | { type: 'error'; id: number; message: string }
  | { type: 'fatal'; message: string }
